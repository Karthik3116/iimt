import json
import os
import unittest
from contextlib import contextmanager
from unittest.mock import patch

import app


class AttendanceTest(unittest.TestCase):
    def setUp(self):
        self.payload = app.FetchRequest(username="test-roll", password="test-only")
        self.secret = os.getenv("OLT_RELAY_SECRET", "")

    def test_rendered_form_and_attendance(self):
        # Intercept every browser request. No real login or network calls.
        logins = []
        browser_page = app.browser_page

        def respond(route):
            req = route.request
            if req.url == app.LOGIN_URL:
                if req.method == "POST":
                    logins.append(req.url)
                    route.fulfill(body="pageRedirect||")
                else:
                    route.fulfill(content_type="text/html", body="""
                        <form onsubmit="event.preventDefault();
                          fetch(location.href, {method:'POST'}).then(() => location='/SubjectAttendance')">
                          <input name="ctl00$Login1$LoginView1$UserName">
                          <input type="password" name="ctl00$Login1$LoginView1$Password">
                          <button type="submit">Login</button>
                        </form>
                    """)
            elif req.url == app.ATTENDANCE_URL:
                route.fulfill(content_type="text/html", body=f"""
                    <input type="hidden" name="__VIEWSTATE" value="fixture">
                    <table id="{app.TABLE_ID}">
                      <tr><th>Roll</th><th>Name</th><th>1<br>01-02-26<br>09:00</th>
                          <th>Attended</th><th>Total</th></tr>
                      <tr><td>test-roll</td><td>Student</td><td>P</td><td>1</td><td>1</td></tr>
                    </table>
                """)
            else:
                route.abort()

        @contextmanager
        def fixture():
            with browser_page() as page:
                page.route("**/*", respond)
                yield page

        with patch.object(app, "browser_page", fixture), patch.object(app.cf_requests, "Session") as session:
            first = session.return_value.get.return_value
            first.status_code, first.url, first.headers, first.text = 200, app.LOGIN_URL, {}, "<html></html>"
            result = app.olt_fetch(self.payload, self.secret)
            session.return_value.post.assert_not_called()
        self.assertEqual(logins, [app.LOGIN_URL])
        self.assertEqual(result.status_code, 200)
        records = json.loads(result.body)["results"]
        self.assertEqual(len(records), len(app.TERMS["Term-II"]))
        self.assertEqual(records["Business Ethics"]["attended"], 1)

    def test_no_second_login_or_error_detail_leak(self):
        for error, status in [(ValueError("INVALID_CREDS"), 400),
                              (RuntimeError("CLOUDFLARE_BLOCK:detail"), 502),
                              (RuntimeError("private detail"), 502)]:
            with patch.object(app, "scrape_olt_curl", side_effect=error), patch.object(app, "scrape_olt_browser") as browser:
                result = app.olt_fetch(self.payload, self.secret)
                self.assertEqual(result.status_code, status)
                self.assertNotIn(b"detail", result.body)
                browser.assert_not_called()
