import os
import re
import threading
import time
from urllib.parse import urlencode, urlsplit
from contextlib import contextmanager
from playwright.sync_api import sync_playwright, TimeoutError as BrowserTimeout

from bs4 import BeautifulSoup
from curl_cffi import requests as cf_requests
from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel

BASE_URL = "https://olt.iimtrichy.ac.in"
LOGIN_URL = f"{BASE_URL}/default.aspx?ReturnUrl=%2fSubjectAttendance"
ATTENDANCE_URL = f"{BASE_URL}/SubjectAttendance"
OLT_PROGRAM = "PGPM 2026-28"

TERMS = {
    "Term-I": [
        "Business Statistics",
        "Financial Reporting and Analysis",
        "Managerial Communication",
        "Managerial Economics",
        "Marketing Management -I",
        "Micro Organizational Behaviour",
    ],
    "Term-II": [
        "Business Ethics",
        "Corporate Finance",
        "Information Systems for Managers",
        "Macro Economics for Managers",
        "Macro Organizational Behaviour",
        "Marketing Management-II",
        "Operations Research for Managers",
        "The Entrepreneurial Manager",
    ],
}

SUBJECT_DROPDOWN = "ctl00$Main$AttendanceReport$ProgTermSubSec1$DropDownListSubjectName"
SECTION_DROPDOWN = "ctl00$Main$AttendanceReport$ProgTermSubSec1$DropDownListSection"
PROGRAM_DROPDOWN = "ctl00$Main$AttendanceReport$ProgTermSubSec1$DropDownListProgramName"
TERM_DROPDOWN = "ctl00$Main$AttendanceReport$ProgTermSubSec1$DropDownListTermNo"
TABLE_ID = "ctl00_Main_AttendanceReport_GridViewAttendanceMerged"

app = FastAPI()
browser_lock = threading.Lock()


class FetchRequest(BaseModel):
    username: str
    password: str
    section: str = "A"
    term: str = "Term-II"


def log(msg: str):
    print(f"[OLT-Relay] {msg}", flush=True)


def parse_full_form(html: str) -> dict:
    soup = BeautifulSoup(html or "", "html.parser")
    data = {}
    for el in soup.find_all("input"):
        name = el.get("name")
        if not name:
            continue
        input_type = el.get("type", "text").lower()
        if input_type in ["submit", "button", "reset", "image"]:
            continue
        if input_type in ["checkbox", "radio"] and not el.has_attr("checked"):
            continue
        data[name] = el.get("value", "") or ""

    for el in soup.find_all("select"):
        name = el.get("name")
        if not name:
            continue
        opt = el.find("option", selected=True) or el.find("option")
        data[name] = opt.get("value", "") if opt else ""
    return data


def update_state(state: dict, response_text: str):
    if not response_text:
        return
    for match in re.finditer(r"(?:^|\|)hiddenField\|([^|]*)\|([^|]*)", response_text):
        state[match.group(1)] = match.group(2)


def get_subject_options(html: str) -> list:
    if not html:
        return []
    soup = BeautifulSoup(html, "html.parser")
    options = []
    for select_el in soup.find_all("select"):
        ident = select_el.get("name") or select_el.get("id") or ""
        if not ident.endswith("DropDownListSubjectName"):
            continue
        for opt in select_el.find_all("option"):
            val = opt.get("value")
            if val is None or val == "":
                continue
            text = re.sub(r"\s+", " ", opt.get_text()).strip()
            options.append({"value": val, "text": text})
    return options


def normalize_name(value) -> str:
    return re.sub(r"[^a-z0-9]", "", str(value or "").lower())


def loose_name(value) -> str:
    return normalize_name(value).replace("s", "")


def resolve_subject_value(subject: str, options: list):
    if not options:
        return subject, False
    norm = normalize_name(subject)
    loose = loose_name(subject)
    for o in options:
        if normalize_name(o["text"]) == norm or normalize_name(o["value"]) == norm:
            return o["value"], True
    for o in options:
        if loose_name(o["text"]) == loose or loose_name(o["value"]) == loose:
            return o["value"], True
    for o in options:
        opt_name = loose_name(o["text"])
        if opt_name and (opt_name in loose or loose in opt_name):
            return o["value"], True
    return subject, False


def not_started_result():
    return {"classes": [], "attended": 0, "total": 0, "percentage": None, "notStarted": True}


def parse_integer(value) -> int:
    m = re.match(r"^\s*[+-]?\d+", str(value or ""))
    return int(m.group()) if m else 0


def extract_attendance(html: str, roll_no: str):
    soup = BeautifulSoup(html or "", "html.parser")
    table = soup.find("table", id=TABLE_ID)
    if not table:
        return None

    rows = table.find_all("tr")
    if len(rows) < 2:
        return None

    header_cells = rows[0].find_all("th")
    classes = []
    for cell in header_cells[2:-2]:
        header_soup = BeautifulSoup(str(cell), "html.parser")
        for br in header_soup.find_all("br"):
            br.replace_with("\n")
        parts = [p.strip() for p in header_soup.get_text().split("\n") if p.strip()]
        if len(parts) >= 3:
            classes.append({"class": parts[0], "date": parts[1], "time": parts[2]})
        else:
            full_text = re.sub(r"\s+", " ", cell.get_text(" ", strip=True)).strip()
            m = re.search(r"(\d+)\s+(\d{2}-\d{2}-\d{2})\s+(\d{2}:\d{2})", full_text)
            if m:
                classes.append({"class": m.group(1), "date": m.group(2), "time": m.group(3)})
            else:
                classes.append({"class": full_text, "date": "", "time": ""})

    if not classes:
        return not_started_result()

    expected_roll = str(roll_no).strip()
    user_row = None
    for row in rows[1:]:
        cells = row.find_all("td")
        if cells and re.sub(r"\s+", " ", cells[0].get_text(" ", strip=True)).strip() == expected_roll:
            user_row = cells
            break

    if user_row is None:
        return None
    if len(user_row) < len(classes) + 4:
        return not_started_result()

    attendance_values = []
    for idx in range(2, len(user_row) - 2):
        ci = idx - 2
        if ci >= len(classes):
            break
        status = re.sub(r"\s+", " ", user_row[idx].get_text("", strip=True)).strip()
        attendance_values.append({**classes[ci], "status": status})

    attended = parse_integer(user_row[-2].get_text(" ", strip=True))
    total = parse_integer(user_row[-1].get_text(" ", strip=True))
    percentage = f"{(attended / total) * 100:.2f}" if total else None

    return {
        "classes": attendance_values,
        "attended": attended,
        "total": total,
        "percentage": percentage,
    }


class DynamicLogin(Exception):
    """The initial HTML requires rendering before a login can be attempted."""


def is_cf_response(resp) -> bool:
    if resp.headers.get("cf-mitigated"):
        return True
    if resp.status_code in (403, 503):
        server = (resp.headers.get("server") or "").lower()
        body = (resp.text or "").lower()
        if "cloudflare" in server or "just a moment" in body or "attention required" in body:
            return True
    return False


# ============================================================
# TIER 1: FAST PATH VIA curl_cffi (~30 MB RAM, ~4 SECONDS)
# ============================================================

def scrape_olt_curl(username: str, password: str, section: str, term: str) -> dict:
    resolved_term = term if term in TERMS else "Term-II"
    subjects = TERMS[resolved_term]
    clean_section = str(section or "A").strip().upper()
    t0 = time.time()

    session = cf_requests.Session(impersonate="firefox")
    session.headers.update({"Accept-Language": "en-IN,en-US;q=0.9,en;q=0.8"})

    def postback(state: dict, field: str, value: str) -> str:
        data = dict(state)
        data[field] = value
        data["ctl00$ToolkitScriptManager1"] = f"ctl00$UpdatePanel1|{field}"
        data["__EVENTTARGET"] = field
        data["__EVENTARGUMENT"] = ""
        data["__LASTFOCUS"] = ""
        data["__ASYNCPOST"] = "true"
        r = session.post(
            ATTENDANCE_URL,
            data=data,
            headers={
                "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
                "Cache-Control": "no-cache",
                "X-MicrosoftAjax": "Delta=true",
                "X-Requested-With": "XMLHttpRequest",
                "Origin": BASE_URL,
                "Referer": ATTENDANCE_URL,
            },
            allow_redirects=False,
            timeout=15,
        )
        if is_cf_response(r):
            raise RuntimeError(f"CLOUDFLARE_BLOCK:curl_cffi dropdown blocked (HTTP {r.status_code}, ray: {r.headers.get('cf-ray', 'n/a')})")
        update_state(state, r.text)
        state[field] = value
        return r.text

    r1 = session.get(LOGIN_URL, allow_redirects=True, timeout=15)
    log(f"curl_cffi GET login: HTTP {r1.status_code} ({time.time() - t0:.1f}s) ray={r1.headers.get('cf-ray', 'n/a')}")
    if is_cf_response(r1):
        raise RuntimeError(f"CLOUDFLARE_BLOCK:curl_cffi GET blocked (HTTP {r1.status_code}, ray: {r1.headers.get('cf-ray', 'n/a')})")

    if r1.status_code != 200 or urlsplit(r1.url).netloc != urlsplit(BASE_URL).netloc:
        raise RuntimeError("Unexpected OLT login response")
    state = parse_full_form(r1.text)
    if not state.get("__VIEWSTATE") or "ctl00$Login1$LoginView1$Password" not in state:
        raise DynamicLogin()

    state["ctl00$Login1$LoginView1$UserName"] = username
    state["ctl00$Login1$LoginView1$Password"] = password
    state["ctl00$Login1$TextBoxIP"] = ""
    state["ctl00$Login1$TextBoxOTP"] = ""
    state["ctl00$ToolkitScriptManager1"] = "ctl00$UpdatePanel1|ctl00$Login1$LoginView1$ButtonLogin"
    state["__EVENTTARGET"] = "ctl00$Login1$LoginView1$ButtonLogin"
    state["__EVENTARGUMENT"] = ""
    state["__LASTFOCUS"] = ""
    state["__ASYNCPOST"] = "true"

    r2 = session.post(
        LOGIN_URL,
        data=state,
        headers={
            "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
            "Cache-Control": "no-cache",
            "X-MicrosoftAjax": "Delta=true",
            "X-Requested-With": "XMLHttpRequest",
            "Origin": BASE_URL,
            "Referer": LOGIN_URL,
        },
        allow_redirects=False,
        timeout=15,
    )
    log(f"curl_cffi POST login: HTTP {r2.status_code} ({time.time() - t0:.1f}s) ray={r2.headers.get('cf-ray', 'n/a')}")
    if is_cf_response(r2):
        raise RuntimeError(f"CLOUDFLARE_BLOCK:curl_cffi POST blocked (HTTP {r2.status_code}, ray: {r2.headers.get('cf-ray', 'n/a')})")

    if r2.status_code >= 400:
        raise RuntimeError("OLT login unavailable")
    if "pageRedirect||" not in r2.text:
        raise ValueError("INVALID_CREDS")

    r3 = session.get(ATTENDANCE_URL, headers={"Referer": LOGIN_URL}, allow_redirects=True, timeout=15)
    if is_cf_response(r3):
        raise RuntimeError(f"CLOUDFLARE_BLOCK:curl_cffi attendance GET blocked (HTTP {r3.status_code})")

    if r3.status_code != 200 or "__VIEWSTATE" not in r3.text:
        raise RuntimeError("OLT attendance form unavailable")
    state = parse_full_form(r3.text)
    subject_options = get_subject_options(r3.text)

    if state.get(PROGRAM_DROPDOWN) != OLT_PROGRAM:
        html = postback(state, PROGRAM_DROPDOWN, OLT_PROGRAM)
        opts = get_subject_options(html)
        if opts:
            subject_options = opts

    if state.get(TERM_DROPDOWN) != resolved_term:
        html = postback(state, TERM_DROPDOWN, resolved_term)
        opts = get_subject_options(html)
        if opts:
            subject_options = opts

    results = {}
    for subject in subjects:
        resolved_val, matched = resolve_subject_value(subject, subject_options)
        candidates = (
            [str(resolved_val)]
            if matched
            else list(dict.fromkeys([str(resolved_val), str(resolved_val).strip(), str(resolved_val).strip() + " "]))
        )
        attendance_data = None
        for candidate in candidates:
            postback(state, SUBJECT_DROPDOWN, candidate)
            section_html = postback(state, SECTION_DROPDOWN, clean_section)
            attendance_data = extract_attendance(section_html, username)
            if attendance_data is not None:
                break
        results[subject] = attendance_data if attendance_data is not None else not_started_result()

    log(f"curl_cffi SUCCESS in {time.time() - t0:.1f}s")
    return {"success": True, "results": results, "section": clean_section, "term": resolved_term}


# ============================================================
# TIER 2: RENDER JAVASCRIPT-DEPENDENT OLT FORMS
# ============================================================

def dropdown_postback_browser(page, state: dict, field: str, value: str) -> str:
    data = dict(state)
    data[field] = value
    data["ctl00$ToolkitScriptManager1"] = f"ctl00$UpdatePanel1|{field}"
    data["__EVENTTARGET"] = field
    data["__EVENTARGUMENT"] = ""
    data["__LASTFOCUS"] = ""
    data["__ASYNCPOST"] = "true"

    body_str = urlencode(data)
    res = page.evaluate(
        """({ targetUrl, bodyStr }) => new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', targetUrl, true);
            xhr.withCredentials = true;
            xhr.setRequestHeader('Content-Type', 'application/x-www-form-urlencoded; charset=utf-8');
            xhr.setRequestHeader('Cache-Control', 'no-cache');
            xhr.setRequestHeader('X-MicrosoftAjax', 'Delta=true');
            xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
            xhr.onload = () => resolve({
                status: xhr.status,
                cfMitigated: xhr.getResponseHeader('cf-mitigated') || '',
                cfRay: xhr.getResponseHeader('cf-ray') || '',
                text: xhr.responseText || ''
            });
            xhr.timeout = 12000;
            xhr.ontimeout = () => reject(new Error('OLT dropdown timeout'));
            xhr.onerror = () => reject(new Error('XHR error during OLT dropdown postback'));
            xhr.send(bodyStr);
        })""",
        {"targetUrl": ATTENDANCE_URL, "bodyStr": body_str},
    )

    if res["cfMitigated"] or res["status"] in (403, 503):
        raise RuntimeError(
            f"CLOUDFLARE_BLOCK:Dropdown POST blocked (HTTP {res['status']}, ray: {res['cfRay']})"
        )

    if res["status"] != 200:
        raise RuntimeError("Attendance dropdown unavailable")
    update_state(state, res["text"])
    state[field] = value
    return res["text"]


@contextmanager
def browser_page():
    with sync_playwright() as driver:
        browser = driver.chromium.launch(headless=True, timeout=15000)
        try:
            page = browser.new_page()
            page.set_default_timeout(12000)
            yield page
        finally:
            browser.close()


def check_page(page, response):
    if not response or not page.url.startswith(BASE_URL + "/"):
        raise RuntimeError("Unexpected OLT destination")
    if (response.headers.get("cf-mitigated") or response.status in (403, 503)
            or "just a moment" in page.title().lower()):
        raise RuntimeError("CLOUDFLARE_BLOCK:Interactive verification required")
    if response.status != 200:
        raise RuntimeError("OLT unavailable")


def scrape_olt_browser(username: str, password: str, section: str, term: str) -> dict:
    resolved_term = term if term in TERMS else "Term-II"
    subjects = TERMS[resolved_term]
    clean_section = str(section or "A").strip().upper()
    t0 = time.time()

    log("Rendering the OLT login form")
    with browser_page() as page:
        res = page.goto(LOGIN_URL, wait_until="domcontentloaded", timeout=18000)
        check_page(page, res)
        user_input = page.locator(
            'input[name="ctl00$Login1$LoginView1$UserName"], #ctl00_Login1_LoginView1_UserName'
        ).first
        pass_input = page.locator(
            'input[name="ctl00$Login1$LoginView1$Password"], #ctl00_Login1_LoginView1_Password'
        ).first
        login_btn = page.locator(
            '#ctl00_Login1_LoginView1_ButtonLogin, [name="ctl00$Login1$LoginView1$ButtonLogin"], input[type="submit"], button[type="submit"]'
        ).first

        user_input.wait_for(state="visible")
        pass_input.wait_for(state="visible")
        # Never submit saved credentials after a redirect to another origin.
        if not page.url.startswith(BASE_URL + "/") or not pass_input.evaluate(
            "input => input.form && new URL(input.form.action).origin === location.origin"
        ):
            raise RuntimeError("Unexpected OLT login destination")
        user_input.fill(username)
        pass_input.fill(password)

        with page.expect_response(
            lambda r: r.url.startswith(BASE_URL + "/") and r.request.method == "POST",
            timeout=15000,
        ) as resp_info:
            login_btn.click()

        login_res = resp_info.value
        log(f"OLT login submission HTTP {login_res.status}")
        if login_res.headers.get("cf-mitigated") or login_res.status in (403, 503):
            raise RuntimeError("CLOUDFLARE_BLOCK:Verification required")
        if login_res.status >= 400:
            raise RuntimeError("OLT login unavailable")
        # The login page can navigate before the AJAX response body is available.
        # Wait for the destination instead of reading a discarded response.
        try:
            page.wait_for_url(ATTENDANCE_URL + "**", timeout=10000, wait_until="domcontentloaded")
        except BrowserTimeout:
            if page.get_by_text(re.compile("invalid (username|password|credentials)", re.I)).first.is_visible():
                raise ValueError("INVALID_CREDS")
            raise
        page.locator('input[name="__VIEWSTATE"]').first.wait_for(state="attached")
        att_html = page.content()
        state = parse_full_form(att_html)
        subject_options = get_subject_options(att_html)

        if state.get(PROGRAM_DROPDOWN) != OLT_PROGRAM:
            html = dropdown_postback_browser(page, state, PROGRAM_DROPDOWN, OLT_PROGRAM)
            opts = get_subject_options(html)
            if opts:
                subject_options = opts

        if state.get(TERM_DROPDOWN) != resolved_term:
            html = dropdown_postback_browser(page, state, TERM_DROPDOWN, resolved_term)
            opts = get_subject_options(html)
            if opts:
                subject_options = opts

        results = {}
        for subject in subjects:
            resolved_val, matched = resolve_subject_value(subject, subject_options)
            candidates = (
                [str(resolved_val)]
                if matched
                else list(dict.fromkeys([str(resolved_val), str(resolved_val).strip(), str(resolved_val).strip() + " "]))
            )
            attendance_data = None
            for candidate in candidates:
                dropdown_postback_browser(page, state, SUBJECT_DROPDOWN, candidate)
                section_html = dropdown_postback_browser(page, state, SECTION_DROPDOWN, clean_section)
                attendance_data = extract_attendance(section_html, username)
                if attendance_data is not None:
                    break
            results[subject] = attendance_data if attendance_data is not None else not_started_result()

        log(f"Browser SUCCESS in {time.time() - t0:.1f}s")
        return {"success": True, "results": results, "section": clean_section, "term": resolved_term}



@app.api_route("/", methods=["GET", "HEAD"])
def health():
    return {"ok": True, "service": "olt-camoufox-relay", "version": 2}


@app.post("/api/olt-fetch")
def olt_fetch(payload: FetchRequest, x_relay_secret: str = Header(default="")):
    expected = os.getenv("OLT_RELAY_SECRET", "")
    if expected and x_relay_secret != expected:
        raise HTTPException(status_code=401, detail="Unauthorized relay call")

    username = payload.username.strip()

    args = (username, payload.password, payload.section, payload.term)
    try:
        try:
            data = scrape_olt_curl(*args)
        except DynamicLogin:
            # Only switch before a login is submitted. Never resubmit a user's credentials.
            if not browser_lock.acquire(timeout=5):
                return JSONResponse(status_code=429, content={
                    "code": "SERVER_BUSY", "error": "Attendance service is busy. Please try again shortly."
                })
            try:
                data = scrape_olt_browser(*args)
            finally:
                browser_lock.release()
        return JSONResponse(status_code=200, content=data)
    except Exception as err:
        # Do not log form values, session cookies, or browser exception payloads.
        log(f"Attendance request failed ({type(err).__name__})")
        if isinstance(err, ValueError) and str(err) == "INVALID_CREDS":
            return JSONResponse(status_code=400, content={"code": "INVALID_CREDS", "error": "Invalid OLT Credentials"})
        code = "RELAY_ERROR"
        message = "OLT could not load the attendance form. Try opening attendance in OLT."
        if str(err).startswith("CLOUDFLARE_BLOCK:"):
            code = "CLOUDFLARE_BLOCK"
            message = "OLT requires interactive verification. Open the OLT portal to view attendance."
        elif isinstance(err, BrowserTimeout):
            code = "OLT_TIMEOUT"
            message = "OLT took too long to load. Please try again later or open OLT directly."
        return JSONResponse(status_code=502, content={"code": code, "error": message})
