import gc
import os
import re
import threading
import time
from urllib.parse import urlencode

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

    state = parse_full_form(r1.text)
    if "__VIEWSTATE" not in state:
        raise RuntimeError("curl_cffi: login form missing __VIEWSTATE")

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

    if "pageRedirect||" not in r2.text:
        raise ValueError("INVALID_CREDS")

    r3 = session.get(ATTENDANCE_URL, headers={"Referer": LOGIN_URL}, allow_redirects=True, timeout=15)
    if is_cf_response(r3):
        raise RuntimeError(f"CLOUDFLARE_BLOCK:curl_cffi attendance GET blocked (HTTP {r3.status_code})")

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
# TIER 2: LOW-RAM HEADLESS CAMOUFOX FALLBACK (NO XVFB)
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
            xhr.onerror = () => reject(new Error('XHR error during OLT dropdown postback'));
            xhr.send(bodyStr);
        })""",
        {"targetUrl": ATTENDANCE_URL, "bodyStr": body_str},
    )

    if res["cfMitigated"] or res["status"] in (403, 503):
        raise RuntimeError(
            f"CLOUDFLARE_BLOCK:Dropdown POST blocked (HTTP {res['status']}, ray: {res['cfRay']})"
        )

    update_state(state, res["text"])
    state[field] = value
    return res["text"]


def wait_if_cloudflare(page, max_seconds=12):
    for _ in range(max_seconds):
        title = (page.title() or "").lower()
        if "just a moment" not in title and "attention required" not in title:
            return
        for frame in page.frames:
            if "challenges.cloudflare.com" in frame.url:
                try:
                    box = frame.frame_element().bounding_box()
                    if box:
                        page.mouse.click(box["x"] + 30, box["y"] + box["height"] / 2)
                except Exception:
                    pass
        page.wait_for_timeout(1000)


def scrape_olt_camoufox(username: str, password: str, section: str, term: str) -> dict:
    from camoufox.sync_api import Camoufox

    resolved_term = term if term in TERMS else "Term-II"
    subjects = TERMS[resolved_term]
    clean_section = str(section or "A").strip().upper()
    t0 = time.time()

    log("Launching low-RAM headless Camoufox fallback...")
    try:
        with Camoufox(
            headless=True,
            humanize=True,
            block_images=True,
            window=(1280, 720),
            i_know_what_im_doing=True,
            firefox_user_prefs={
                "dom.ipc.processCount": 1,
                "browser.cache.memory.enable": False,
                "browser.cache.disk.enable": False,
                "media.memory_cache_max_size": 0,
                "image.mem.surfacecache.max_size_kb": 16384,
            },
        ) as browser:
            page = browser.new_page()
            page.set_default_timeout(25000)

            res = page.goto(LOGIN_URL, wait_until="domcontentloaded")
            log(f"Camoufox GET login: HTTP {res.status if res else 0} ({time.time() - t0:.1f}s)")
            wait_if_cloudflare(page, 12)

            user_input = page.locator(
                'input[name="ctl00$Login1$LoginView1$UserName"], #ctl00_Login1_LoginView1_UserName'
            ).first
            pass_input = page.locator(
                'input[name="ctl00$Login1$LoginView1$Password"], #ctl00_Login1_LoginView1_Password'
            ).first
            login_btn = page.locator(
                '#ctl00_Login1_LoginView1_ButtonLogin, [name="ctl00$Login1$LoginView1$ButtonLogin"], input[type="submit"], button[type="submit"]'
            ).first

            if not user_input.is_visible():
                status = res.status if res else 0
                ray = res.headers.get("cf-ray") if res else "n/a"
                raise RuntimeError(f"CLOUDFLARE_BLOCK:Camoufox login page blocked (HTTP {status}, ray: {ray})")

            user_input.click()
            user_input.fill(username)
            pass_input.click()
            pass_input.fill(password)
            page.wait_for_timeout(300)

            with page.expect_response(
                lambda r: "default.aspx" in r.url.lower() and r.request.method == "POST",
                timeout=25000,
            ) as resp_info:
                login_btn.click()

            login_res = resp_info.value
            login_text = login_res.text()
            log(f"Camoufox POST login: HTTP {login_res.status} ({time.time() - t0:.1f}s)")
            page.wait_for_timeout(800)

            if login_res.headers.get("cf-mitigated") or login_res.status in (403, 503):
                raise RuntimeError(
                    f"CLOUDFLARE_BLOCK:Camoufox login POST blocked (HTTP {login_res.status}, ray: {login_res.headers.get('cf-ray', 'n/a')})"
                )

            if "pageRedirect||" not in login_text and "default.aspx" in page.url.lower():
                raise ValueError("INVALID_CREDS")

            att_res = page.goto(ATTENDANCE_URL, wait_until="domcontentloaded")
            wait_if_cloudflare(page, 8)
            att_html = page.content()

            if att_res and (att_res.headers.get("cf-mitigated") or att_res.status in (403, 503)):
                raise RuntimeError(f"CLOUDFLARE_BLOCK:Attendance page blocked (HTTP {att_res.status})")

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

            log(f"Camoufox SUCCESS in {time.time() - t0:.1f}s")
            return {"success": True, "results": results, "section": clean_section, "term": resolved_term}
    finally:
        gc.collect()


@app.api_route("/", methods=["GET", "HEAD"])
def health():
    return {"ok": True, "service": "olt-camoufox-relay"}


@app.post("/api/olt-fetch")
def olt_fetch(payload: FetchRequest, x_relay_secret: str = Header(default="")):
    expected = os.getenv("OLT_RELAY_SECRET", "")
    if expected and x_relay_secret != expected:
        raise HTTPException(status_code=401, detail="Unauthorized relay call")

    username = payload.username.strip()

    # 1. Try ultra-fast, low-RAM curl_cffi first (no lock needed)
    try:
        data = scrape_olt_curl(username, payload.password, payload.section, payload.term)
        return JSONResponse(status_code=200, content=data)
    except ValueError as err:
        if str(err) == "INVALID_CREDS":
            return JSONResponse(status_code=400, content={"code": "INVALID_CREDS", "error": "Invalid OLT Credentials"})
        return JSONResponse(status_code=400, content={"error": str(err)})
    except Exception as fast_err:
        log(f"curl_cffi failed ({fast_err}), falling back to Camoufox...")

    # 2. Fall back to low-RAM headless Camoufox (serialized to stay under 512 MB RAM)
    if not browser_lock.acquire(blocking=True, timeout=60):
        return JSONResponse(
            status_code=429,
            content={"code": "SERVER_BUSY", "error": "Relay is busy with another student. Try again in 20 seconds."},
        )
    try:
        data = scrape_olt_camoufox(username, payload.password, payload.section, payload.term)
        return JSONResponse(status_code=200, content=data)
    except ValueError as err:
        if str(err) == "INVALID_CREDS":
            return JSONResponse(status_code=400, content={"code": "INVALID_CREDS", "error": "Invalid OLT Credentials"})
        return JSONResponse(status_code=400, content={"error": str(err)})
    except RuntimeError as err:
        msg = str(err)
        if msg.startswith("CLOUDFLARE_BLOCK:"):
            return JSONResponse(status_code=502, content={"code": "CLOUDFLARE_BLOCK", "error": msg.split(":", 1)[1]})
        return JSONResponse(status_code=502, content={"code": "RELAY_ERROR", "error": msg})
    except Exception as err:
        return JSONResponse(status_code=500, content={"code": "RELAY_ERROR", "error": str(err)})
    finally:
        browser_lock.release()