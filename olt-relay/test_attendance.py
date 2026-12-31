"""Offline regression tests for the DrissionPage attendance relay."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from threading import Barrier
import time
import unittest
from unittest.mock import Mock, patch

import app
from browser_pool import BrowserBusy, BrowserPool


class FakeBrowser:
    def __init__(self):
        self.browser = self
        self.contexts = {}
        self.count = 0
        self.closed = False
        self.fail_cleanup = False

    def _run_cdp(self, cmd, **kwargs):
        if cmd == 'Target.createBrowserContext':
            self.count += 1
            self.contexts[self.count] = Mock()
            return dict(browserContextId=self.count)
        key = kwargs['browserContextId']
        if cmd == 'Target.createTarget':
            return dict(targetId=key)
        if cmd == 'Target.disposeBrowserContext':
            if self.fail_cleanup:
                raise RuntimeError('disconnected')
            del self.contexts[key]
            return {}
        raise AssertionError(cmd)

    def get_tab(self, target):
        tab = self.contexts[target]
        tab.run_cdp.return_value = dict(targetInfo=dict(browserContextId=target))
        tab.run_js.return_value = True
        tab.url = app.LOGIN_URL
        return tab

    def run_js(self, *args, **kwargs):
        return int(not self.closed)

    def quit(self, **kwargs):
        self.closed = True
        self.contexts.clear()


class AttendanceTest(unittest.TestCase):
    def setUp(self):
        self.pressure = self.use_patch('browser_pool.memory_pressure', return_value=0.2)
        self.pool = BrowserPool(FakeBrowser, lambda tab: None, lambda tab: None, lambda msg: None)
        self.pool.HEARTBEAT = 0.03
        self.use_patch('app.pool', new=self.pool)
        self.pool.start()
        self.addCleanup(self.pool.stop)
        self.wait(lambda: self.pool.status()['loginPreloaded'])
        self.root = self.pool.root

    def use_patch(self, *args, **kwargs):
        stub = patch(*args, **kwargs)
        self.addCleanup(stub.stop)
        return stub.start()

    def wait(self, check):
        deadline = time.monotonic() + 3
        while not check():
            self.assertLess(time.monotonic(), deadline, self.pool.status())
            time.sleep(0.005)

    def fetch(self, name='student'):
        payload = app.FetchRequest(username=name, password='fixture')
        return app.olt_fetch(payload, os.getenv('OLT_RELAY_SECRET', ''))

    def test_parallel_fetches_have_distinct_sessions_and_no_result_cache(self):
        barrier = Barrier(2)
        tabs = []

        def login(tab, name, password, warm):
            tabs.append(tab)
            tab.owner = name
            barrier.wait(timeout=2)
            return 0, 0

        def subject(tab, term, section, name, **kwargs):
            self.assertEqual(tab.owner, name)
            return dict(headers=['Roll', 'Name', '1', 'Attended', 'Total'],
                        row=[name, 'Student', 'P', '1', '1'])

        self.use_patch('app.wait_portal')
        self.use_patch('app.login', side_effect=login)
        self.use_patch('app.run_step', side_effect=subject)
        self.use_patch('app.fetch_parallel', return_value=({}, []))
        with ThreadPoolExecutor(max_workers=2) as executor:
            for _ in range(2):
                for response in executor.map(self.fetch, ['first', 'second']):
                    self.assertEqual(response.status_code, 200)
                    records = json.loads(response.body)['results']
                    self.assertEqual(len(records), len(app.TERMS['Term-II']))
                    self.assertEqual(records['Business Ethics']['attended'], 1)
        self.assertEqual(len(set(tabs)), 4)
        self.wait(lambda: self.pool.status()['loginPreloaded'])
        self.assertEqual(len(self.root.contexts), 1)

    def test_no_second_login_or_error_detail_leak(self):
        for error, status in [(ValueError('INVALID_CREDS'), 400),
                              (RuntimeError('CLOUDFLARE_BLOCK:detail'), 502),
                              (RuntimeError('private detail'), 502)]:
            with patch.object(app, 'login', side_effect=error) as login:
                response = self.fetch()
                self.assertEqual(response.status_code, status)
                self.assertNotIn(b'detail', response.body)
                login.assert_called_once()
                self.assertEqual(self.pool.status()['active'], 0)

    def test_term_three_fetch_uses_course_group_instead_of_regular_section(self):
        self.use_patch('app.login', return_value=(0, 0))
        self.use_patch('app.wait_portal')
        step = self.use_patch('app.run_step', return_value={'notStarted': True})
        for code, title in app.ELECTIVES.items():
            for group in ('A', 'B'):
                step.reset_mock()
                payload = app.FetchRequest(username='student', password='fixture', section='G',
                                           term='Term-III', elective={'code': code, 'group': group})
                result = json.loads(app.olt_fetch(payload, os.getenv('OLT_RELAY_SECRET', '')).body)
                self.assertEqual(list(result['results']), app.TERMS['Term-III'] + [title])
                self.assertEqual([c.args[2] for c in step.call_args_list], ['G'] * 7 + [group])
                self.assertEqual(result['elective'], {'code': code, 'group': group})

    def test_term_three_rejects_missing_or_invalid_choice_before_login(self):
        login = self.use_patch('app.login')
        for choice in [None, {'code': 'STR', 'group': 'A'}, {'code': 'MLC', 'group': 'G'}]:
            payload = app.FetchRequest(username='student', password='fixture', term='Term-III', elective=choice)
            response = app.olt_fetch(payload, os.getenv('OLT_RELAY_SECRET', ''))
            self.assertEqual(json.loads(response.body)['code'], 'ELECTIVE_REQUIRED')
        login.assert_not_called()

    def test_explicit_no_data_still_checks_remaining_subjects_and_elective(self):
        self.use_patch('app.login', return_value=(0, 0))
        self.use_patch('app.wait_portal')
        empty = {'notStarted': True, 'subjectValue': 'STR', 'sectionValue': 'section-A'}
        step = self.use_patch('app.run_step', return_value=empty)
        remaining = app.TERMS['Term-III'][1:]
        fast = {name: {'notStarted': True} for name in remaining}
        parallel = self.use_patch('app.fetch_parallel', return_value=(fast, []))
        payload = app.FetchRequest(username='student', password='fixture', term='Term-III',
                                   section='A', elective={'code': 'MLC', 'group': 'B'})

        def reports():
            response = app.olt_fetch(payload, os.getenv('OLT_RELAY_SECRET', ''))
            self.assertEqual(response.status_code, 200)
            return json.loads(response.body)['results']

        results = reports()
        self.assertEqual(len(results), 8)
        self.assertTrue(all(r == app.not_started_result() for r in results.values()))
        self.assertEqual(parallel.call_args.args[1:], (remaining, 'A', 'student', 'STR', 'section-A'))
        self.assertEqual([(c.kwargs['subject'], c.args[2]) for c in step.call_args_list],
                         [('Strategy', 'A'), ('Managerial Computing', 'B')])
        fast[remaining[0]] = dict(headers=['Roll', 'Name', '1', 'Attended', 'Total'],
                                  row=['student', 'Student', 'A', '0', '1'])
        results = reports()
        self.assertEqual(results[remaining[0]]['percentage'], '0.00')
        self.assertTrue(results['Strategy']['notStarted'])
        self.assertTrue(results['Managerial Computing']['notStarted'])

    def test_unconfirmed_reports_are_not_given_as_unstarted(self):
        timed_out = app.run_step(Mock(), 'Term-II', 'A', 'student', 'Business Ethics', timeout=0)
        for raw in (timed_out, {'unmatched': True}):
            self.assertFalse(app.format_report(raw)['notStarted'])
        self.use_patch('app.login', return_value=(0, 0))
        self.use_patch('app.wait_portal')
        self.use_patch('app.run_step', return_value=timed_out)
        response = self.fetch()
        self.assertEqual(response.status_code, 502)
        self.assertEqual(json.loads(response.body)['code'], 'OLT_TIMEOUT')

    def test_term_two_reopens_stalled_form_once_without_logging_in_again(self):
        login = self.use_patch('app.login', return_value=(0, 0))
        opened = self.use_patch('app.open_attendance')
        complete = dict(headers=['Roll', 'Name', '1', 'Attended', 'Total'],
                        row=['student', 'Test', 'P', '1', '1'])
        subjects = app.TERMS['Term-II']
        fast = {s: complete for s in subjects[2:]}
        self.use_patch('app.fetch_parallel', return_value=(fast, []))
        step = self.use_patch('app.run_step', side_effect=[
            complete, {'timedOut': True, 'reason': 'previous_table'}, complete,
        ])
        result = json.loads(self.fetch().body)
        self.assertEqual(result['section'], 'A')
        self.assertEqual(list(result['results']), subjects)
        self.assertTrue(all(r['attended'] == 1 for r in result['results'].values()))
        self.assertEqual([c.kwargs['subject'] for c in step.call_args_list], [subjects[0], subjects[1], subjects[1]])
        self.assertEqual(opened.call_count, 2)
        opened.assert_called_with(login.call_args.args[0], recovery=True)
        login.assert_called_once()

    def test_term_two_preserves_partial_reports_even_if_no_marks_are_published(self):
        self.use_patch('app.login', return_value=(0, 0))
        self.use_patch('app.wait_portal')
        subjects = app.TERMS['Term-II']
        empty = {'notStarted': True, 'subjectValue': 'ethics', 'sectionValue': 'A'}
        late = {'timedOut': True, 'reason': 'table'}
        self.use_patch('app.fetch_parallel', return_value=({s: empty for s in subjects[2:]}, []))
        step = self.use_patch('app.run_step', side_effect=[empty, late, late])
        response = self.fetch()
        self.assertEqual(response.status_code, 200)
        results = json.loads(response.body)['results']
        self.assertEqual(step.call_count, 3)
        self.assertEqual(sum(bool(r.get('timedOut')) for r in results.values()), 1)
        self.assertFalse(results[subjects[1]]['notStarted'])
        self.assertTrue(results[subjects[0]]['notStarted'])
        self.assertNotIn('reason', results[subjects[1]])

    def test_term_two_stalled_login_session_stops_after_one_form_retry(self):
        login = self.use_patch('app.login', return_value=(0, 0))
        self.use_patch('app.wait_portal')
        step = self.use_patch('app.run_step', return_value={'timedOut': True, 'reason': 'form'})
        response = self.fetch()
        self.assertEqual(response.status_code, 502)
        self.assertEqual(json.loads(response.body)['code'], 'OLT_TIMEOUT')
        self.assertEqual(step.call_count, 2)
        login.assert_called_once()

    def test_term_two_recovery_timeout_keeps_seven_loaded_reports(self):
        self.use_patch('app.login', return_value=(0, 0))
        self.use_patch('app.open_attendance', side_effect=[None, TimeoutError()])
        hit = dict(headers=['Roll', 'Name', '1', 'Attended', 'Total'],
                   row=['student', 'Test', 'A', '0', '1'])
        subjects = app.TERMS['Term-II']
        self.use_patch('app.fetch_parallel', return_value=({s: hit for s in subjects[1:-1]}, []))
        self.use_patch('app.run_step', side_effect=[hit, {'timedOut': True, 'reason': 'table'}])
        response = self.fetch()
        self.assertEqual(response.status_code, 200)
        reports = json.loads(response.body)['results']
        self.assertEqual(sum(r['total'] for r in reports.values()), 7)
        self.assertTrue(reports[subjects[-1]]['timedOut'])

    def test_duplicate_busy_and_bounded_wait(self):
        with self.pool.checkout('student'):
            result = self.fetch('STUDENT')
            self.assertEqual(result.status_code, 429)
            self.assertEqual(json.loads(result.body)['code'], 'SERVER_BUSY')
            with self.pool.checkout('second'):
                with self.assertRaises(BrowserBusy):
                    with self.pool.checkout('third', timeout=0.02):
                        self.fail('third browser admitted')
            self.assertEqual(self.pool.status()['queued'], 0)

    def test_queue_advances_on_release(self):
        def queued():
            with self.pool.checkout('third') as (tab, _):
                return tab
        with ThreadPoolExecutor(max_workers=1) as executor:
            with self.pool.checkout('first'):
                with self.pool.checkout('second') as (tab, _):
                    result = executor.submit(queued)
                    self.wait(lambda: self.pool.status()['queued'] == 1)
                self.assertIsNot(result.result(timeout=2), tab)

    def test_high_memory_reduces_capacity(self):
        self.pressure.return_value = 0.76
        self.assertEqual(self.pool.status()['capacity'], 1)
        with self.pool.checkout('first'):
            with self.assertRaises(BrowserBusy):
                with self.pool.checkout('second', timeout=0.02):
                    self.fail('second browser admitted')

    def test_memory_recycle_runs_after_requests_finish(self):
        with self.pool.checkout('student'):
            self.pool.born -= 130
            self.pressure.return_value = 0.89
            self.wait(lambda: self.pool.status()['recycling'])
            self.assertFalse(self.root.closed)
            self.pressure.return_value = 0.25
        self.wait(lambda: self.root.closed and self.pool.status()['loginPreloaded'])

    def test_expired_form_replaced_without_quitting_chromium(self):
        with self.pool.condition:
            context, tab, created = self.pool.spare
            self.pool.spare = context, tab, created - self.pool.FORM_TTL
            self.pool.condition.notify_all()
        self.wait(lambda: context not in self.root.contexts and self.pool.status()['loginPreloaded'])
        self.assertIs(self.pool.root, self.root)
        self.assertEqual(len(self.root.contexts), 1)

    def test_preload_failure_still_allows_a_fresh_fetch(self):
        self.pool.preload = Mock(side_effect=TimeoutError())
        with self.pool.checkout('first'):
            pass
        self.wait(lambda: self.pool.retry_at > 0 and not self.pool.preparing)
        self.assertFalse(self.root.contexts)
        with self.pool.checkout('second') as (_, warm):
            self.assertFalse(warm)

    def test_unexpected_signed_in_context_never_submits_credentials(self):
        page = Mock(url=app.LOGIN_URL, title='Login')
        page.run_js.return_value = 'already_signed_in'
        with self.assertRaisesRegex(RuntimeError, 'Unexpected signed-in'):
            app.login(page, 'test-roll', 'fixture', True)
        page.run_js.assert_called_once()

    def test_recycle_waits_for_active_sessions(self):
        self.pool.MAX_USES = 1
        with self.pool.checkout('student'):
            with self.pool.checkout('other'):
                pass
            self.assertTrue(self.pool.status()['recycling'])
            self.assertFalse(self.root.closed)
        self.wait(lambda: self.root.closed and self.pool.status()['loginPreloaded'])
        self.assertIsNot(self.root, self.pool.root)

    def test_failed_disposal_replaces_browser(self):
        self.root.fail_cleanup = True
        with self.pool.checkout('student'):
            pass
        self.wait(lambda: self.root.closed and self.pool.status()['loginPreloaded'])

    def test_dead_browser_is_replaced_without_attendance_request(self):
        self.root.closed = True
        self.wait(lambda: self.pool.root is not self.root and self.pool.status()['loginPreloaded'])

    def test_only_warm_login_skips_navigation(self):
        for warm in (True, False):
            tab = Mock(url=app.LOGIN_URL, title='Login')
            tab.run_js.side_effect = ['submitted', 'signed_in']
            app.login(tab, 'test-roll', 'fixture', warm)
            self.assertEqual(tab.get.call_count, int(not warm))
