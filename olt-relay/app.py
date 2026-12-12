import os
import re
import subprocess
import threading
import time
from urllib.parse import urlencode

from bs4 import BeautifulSoup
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


def dropdown_postback(page, state: dict, field: str, value: str) -> str:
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


def wait_if_cloudflare(page, max_seconds=15):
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


def start_xvfb(display=":99"):
    num = display.lstrip(":")
    for path in (f"/tmp/.X{num}-lock", f"/tmp/.X11-unix/X{num}"):
        try:
            os.remove(path)
        except OSError:
            pass

    proc = subprocess.Popen(
        ["Xvfb", display, "-screen", "0", "1920x1080x24", "-ac", "-nolisten", "tcp"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )
    sock = f"/tmp/.X11-unix/X{num}"
    for _ in range(40):
        if proc.poll() is not None:
            err = proc.stderr.read() if proc.stderr else ""
            raise RuntimeError(f"Xvfb exited early (code {proc.returncode}): {err.strip()}")
        if os.path.exists(sock):
            return proc
        time.sleep(0.1)
    return proc


def scrape_olt(username: str, password: str, section: str, term: str) -> dict:
    resolved_term = term if term in TERMS else "Term-II"
    subjects = TERMS[resolved_term]
    clean_section = str(section or "A").strip().upper()

    xvfb_proc = start_xvfb(":99")
    os.environ["DISPLAY"] = ":99"

    try:
        from camoufox.sync_api import Camoufox

        with Camoufox(headless=False, humanize=True, i_know_what_im_doing=True) as browser:
            page = browser.new_page()
            page.set_default_timeout(30000)

            # 1. Open login page
            res = page.goto(LOGIN_URL, wait_until="domcontentloaded")
            wait_if_cloudflare(page, 15)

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
                raise RuntimeError(f"CLOUDFLARE_BLOCK:Login page blocked (HTTP {status}, ray: {ray})")

            # 2. Fill credentials and click Login
            user_input.click()
            user_input.fill(username)
            pass_input.click()
            pass_input.fill(password)
            page.wait_for_timeout(400)

            with page.expect_response(
                lambda r: "default.aspx" in r.url.lower() and r.request.method == "POST",
                timeout=30000,
            ) as resp_info:
                login_btn.click()

            login_res = resp_info.value
            login_text = login_res.text()
            page.wait_for_timeout(1200)

            if login_res.headers.get("cf-mitigated") or login_res.status in (403, 503):
                raise RuntimeError(
                    f"CLOUDFLARE_BLOCK:Login POST blocked (HTTP {login_res.status}, ray: {login_res.headers.get('cf-ray', 'n/a')})"
                )

            if "pageRedirect||" not in login_text and "default.aspx" in page.url.lower():
                raise ValueError("INVALID_CREDS")

            # 3. Navigate to attendance page
            att_res = page.goto(ATTENDANCE_URL, wait_until="domcontentloaded")
            wait_if_cloudflare(page, 10)
            att_html = page.content()

            if att_res and (att_res.headers.get("cf-mitigated") or att_res.status in (403, 503)):
                raise RuntimeError(f"CLOUDFLARE_BLOCK:Attendance page blocked (HTTP {att_res.status})")

            state = parse_full_form(att_html)
            subject_options = get_subject_options(att_html)

            # 4. Select program & term
            if state.get(PROGRAM_DROPDOWN) != OLT_PROGRAM:
                html = dropdown_postback(page, state, PROGRAM_DROPDOWN, OLT_PROGRAM)
                opts = get_subject_options(html)
                if opts:
                    subject_options = opts

            if state.get(TERM_DROPDOWN) != resolved_term:
                html = dropdown_postback(page, state, TERM_DROPDOWN, resolved_term)
                opts = get_subject_options(html)
                if opts:
                    subject_options = opts

            # 5. Fetch each subject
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
                    dropdown_postback(page, state, SUBJECT_DROPDOWN, candidate)
                    section_html = dropdown_postback(page, state, SECTION_DROPDOWN, clean_section)
                    attendance_data = extract_attendance(section_html, username)
                    if attendance_data is not None:
                        break
                results[subject] = attendance_data if attendance_data is not None else not_started_result()

            return {
                "success": True,
                "results": results,
                "section": clean_section,
                "term": resolved_term,
            }
    finally:
        xvfb_proc.terminate()
        try:
            xvfb_proc.wait(timeout=5)
        except Exception:
            xvfb_proc.kill()


@app.get("/")
def health():
    return {"ok": True, "service": "olt-camoufox-relay"}


@app.post("/api/olt-fetch")
def olt_fetch(payload: FetchRequest, x_relay_secret: str = Header(default="")):
    expected = os.getenv("OLT_RELAY_SECRET", "")
    if expected and x_relay_secret != expected:
        raise HTTPException(status_code=401, detail="Unauthorized relay call")

    if not browser_lock.acquire(blocking=True, timeout=60):
        return JSONResponse(
            status_code=429,
            content={"code": "SERVER_BUSY", "error": "Relay is busy with another student. Try again in 20 seconds."},
        )
    try:
        data = scrape_olt(
            username=payload.username.strip(),
            password=payload.password,
            section=payload.section,
            term=payload.term,
        )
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