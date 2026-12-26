import os
import re
import sys
import threading
import time
from urllib.parse import urlsplit

from DrissionPage import ChromiumOptions, ChromiumPage
from DrissionPage.errors import ContextLostError
from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel

# ============================================================
# CONFIGURATION
# ============================================================
BASE_URL = "https://olt.iimtrichy.ac.in"
LOGIN_URL = f"{BASE_URL}/default"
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

SIGNED_IN = "css:#signOffForm, #studdetForm, #attendanceForm"
CHALLENGES = (
    "just a moment",
    "attention required",
    "security verification",
    "access denied",
)

CLOUDFLARE_WAIT = 15
PREP_TIMEOUT = 25
SUBJECT_TIMEOUT = 15

app = FastAPI()
browser_lock = threading.Lock()


class FetchRequest(BaseModel):
    username: str
    password: str
    section: str = "A"
    term: str = "Term-II"


class CloudflareBlockError(RuntimeError):
    """Raised when Cloudflare verification blocks headless retrieval."""


class PortalTimeoutError(TimeoutError):
    """Raised when OLT takes too long to respond."""


def log(msg: str):
    print(f"[OLT-Relay] {msg}", flush=True)


# ============================================================
# BROWSER & PORTAL HELPERS
# ============================================================
def launch_browser():
    opts = ChromiumOptions()
    opts.auto_port()
    opts.headless(True)
    opts.no_imgs(True)
    opts.mute(True)
    opts.set_argument("--window-size", "1366,900")

    chrome_path = os.getenv("CHROME_PATH") or os.getenv("CHROMIUM_PATH")
    if chrome_path:
        opts.set_browser_path(chrome_path)

    if sys.platform.startswith("linux"):
        opts.set_argument("--no-sandbox")
        opts.set_argument("--disable-dev-shm-usage")
        opts.set_argument("--disable-gpu")

    page = ChromiumPage(opts)

    try:
        ua = page.run_js("return navigator.userAgent;") or ""
        if "HeadlessChrome" in ua:
            page.run_cdp(
                "Network.setUserAgentOverride",
                userAgent=ua.replace("HeadlessChrome", "Chrome"),
            )
    except Exception:
        pass

    return page


def wait_portal(page, wait: float = CLOUDFLARE_WAIT):
    deadline = time.monotonic() + wait
    expected_host = urlsplit(BASE_URL).netloc

    while True:
        address = urlsplit(page.url)
        if address.scheme != "https" or address.netloc != expected_host:
            raise RuntimeError("Unexpected OLT destination")

        title = (page.title or "").lower()
        if not any(x in title for x in CHALLENGES):
            return

        if time.monotonic() >= deadline:
            raise CloudflareBlockError("CLOUDFLARE_BLOCK:Interactive verification required")

        time.sleep(0.2)


def is_invalid_creds_page(page) -> bool:
    try:
        return bool(page.run_js("""
            if (document.readyState !== 'complete') return false;
            const busy = window.Sys?.WebForms?.PageRequestManager?.getInstance()?.get_isInAsyncPostBack();
            if (busy || window.jQuery?.active) return false;
            const errEls = document.querySelectorAll(
                '.validation-summary-errors, .text-danger, .alert-danger, ' +
                '[role="alert"], .field-validation-error, #lblMsg, #lblError'
            );
            const errText = [...errEls].map(e => e.innerText || '').join(' ');
            if (/invalid|incorrect|wrong|failed|mismatch/i.test(errText)) return true;
            const body = document.body?.innerText || '';
            return /invalid\\s+(user\\s*name|password|credentials|login)|incorrect\\s+(user\\s*name|password)|login\\s+failed/i.test(body);
        """))
    except Exception:
        return False


def login(page, username: str, password: str):
    page.get(LOGIN_URL)
    wait_portal(page)

    if page.ele(SIGNED_IN, timeout=0.5):
        return

    user = page.ele("#UserName", timeout=15)
    pwd = page.ele("#Password", timeout=10)
    btn = (
        page.ele(
            'css:button[formaction*="handler=Login"], '
            'input[type="submit"][formaction*="handler=Login"]',
            timeout=2,
        )
        or page.ele("xpath://button[normalize-space(.)='Login']", timeout=2)
        or page.ele('css:input[type="submit"][value="Login"]', timeout=2)
    )

    if not (user and pwd and btn):
        wait_portal(page, wait=3)
        raise RuntimeError("OLT login form elements not found")

    valid_form = btn.run_js("""
        const form = this.form;
        if (!form) return false;
        const target = new URL(
            this.getAttribute('formaction') || form.action,
            document.baseURI
        );
        const method = (
            this.getAttribute('formmethod') || form.method
        ).toLowerCase();
        return (
            target.origin === location.origin &&
            target.pathname.toLowerCase() === '/default' &&
            method === 'post'
        );
    """)
    if not valid_form:
        raise RuntimeError("Unexpected OLT login form destination")

    user.input(username, clear=True)
    pwd.input(password, clear=True)
    btn.click()

    time.sleep(0.25)
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        try:
            if page.ele(SIGNED_IN, timeout=0.3):
                return
            wait_portal(page, wait=1)
            if is_invalid_creds_page(page):
                raise ValueError("INVALID_CREDS")
        except ContextLostError:
            pass
        time.sleep(0.15)

    if is_invalid_creds_page(page):
        raise ValueError("INVALID_CREDS")
    raise PortalTimeoutError("OLT login timed out")


# ============================================================
# JS: DROPDOWN STEPPER & PARALLEL IN-BROWSER FETCH
# ============================================================
STEP_JS = r"""
const [program, term, subject, section, roll, prepOnly] = arguments;

if (location.protocol !== 'https:' || location.hostname !== 'olt.iimtrichy.ac.in') {
  return { error: 'UNEXPECTED_URL' };
}

const title = (document.title || '').toLowerCase();
if (['just a moment', 'attention required', 'security verification', 'access denied']
    .some(x => title.includes(x))) {
  return { challenge: true };
}

const norm = v => String(v || '').replace(/\s+/g, ' ').trim();
const clean = v => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const loose = v => clean(v).replace(/s/g, '');
const namesMatch = (a, b) => {
  const ca = clean(a), cb = clean(b);
  if (!ca || !cb) return false;
  if (ca === cb) return true;
  const la = loose(a), lb = loose(b);
  return la === lb || (la && lb && (la.includes(lb) || lb.includes(la)));
};

const findOpt = (sel, wanted) => {
  const opts = [...(sel?.options || [])].filter(o => o.value !== '' && !o.disabled);
  const wLower = norm(wanted).toLowerCase();
  return (
    opts.find(o => norm(o.text).toLowerCase() === wLower) ||
    opts.find(o => clean(o.text) === clean(wanted) || clean(o.value) === clean(wanted)) ||
    opts.find(o => loose(o.text) === loose(wanted) || loose(o.value) === loose(wanted)) ||
    opts.find(o => namesMatch(o.text, wanted))
  );
};

const cellParts = cell => {
  const clone = cell.cloneNode(true);
  clone.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
  return (clone.textContent || '')
    .split(/\r?\n/)
    .map(s => norm(s))
    .filter(Boolean);
};

const form = document.querySelector('#attendanceForm');
if (!form) return { wait: true };

const busy = window.Sys?.WebForms?.PageRequestManager?.getInstance()?.get_isInAsyncPostBack();
if (document.readyState !== 'complete' || busy || window.jQuery?.active) return { wait: true };

const field = n => form.querySelector(`select[name="Selector.${n}"]`);
const selected = f => norm(f?.selectedOptions?.[0]?.text);
const grid = form.querySelector('table[id$="GridViewAttendanceMerged"]');

const steps = prepOnly
  ? [['Program', field('Program'), program], ['Term', field('Term'), term]]
  : [
      ['Program', field('Program'), program],
      ['Term', field('Term'), term],
      ['Subject', field('Subject'), subject],
      ['Section', field('Section'), section],
    ];

for (const [label, f, wanted] of steps) {
  if (!f || f.disabled) return { wait: true };
  const opt = findOpt(f, wanted);
  if (!opt) {
    const validOpts = [...f.options].filter(o => o.value !== '');
    if (!prepOnly && (label === 'Subject' || label === 'Section') && validOpts.length > 0) {
      return { notStarted: true };
    }
    return { wait: true };
  }
  if (namesMatch(selected(f), wanted)) continue;
  window.__oldGrid = grid ? [grid, grid.innerHTML] : null;
  f.selectedIndex = opt.index;
  f.dispatchEvent(new Event('change', { bubbles: true }));
  return { changed: true };
}

if (prepOnly) {
  const sf = field('Subject');
  return sf && !sf.disabled && sf.options.length > 1 ? { ready: true } : { wait: true };
}

const old = window.__oldGrid;
if (!grid || !grid.getClientRects().length) return { wait: true };
if (old && old[0] === grid && old[1] === grid.innerHTML) return { wait: true };

const rawRows = [...grid.rows];
const rows = rawRows.map(r => [...r.cells].map(c => norm(c.textContent)));
const rowIdx = rows.findIndex(r => r[0] === roll);
if (rowIdx === -1) return { wait: true };
const row = rows[rowIdx];

const hdrIdx = rows.findIndex(r => r.length === row.length && /roll/i.test(r[0]));
if (hdrIdx === -1) return { wait: true };
const headers = rows[hdrIdx];
if (!/attended/i.test(headers[headers.length - 2]) || !/total/i.test(headers[headers.length - 1])) {
  return { wait: true };
}

const headerParts = [...rawRows[hdrIdx].cells].map(cellParts);
return {
  headers,
  headerParts,
  row,
  subject: selected(field('Subject')),
  section: selected(field('Section')),
};
"""

PARALLEL_FETCH_JS = r"""
const [subjects, section, roll] = arguments;
window.__oltDone = false;
window.__oltOut = {};

(async () => {
  const norm = v => String(v || '').replace(/\s+/g, ' ').trim();
  const clean = v => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const loose = v => clean(v).replace(/s/g, '');
  const namesMatch = (a, b) => {
    const ca = clean(a), cb = clean(b);
    if (!ca || !cb) return false;
    if (ca === cb) return true;
    const la = loose(a), lb = loose(b);
    return la === lb || (la && lb && (la.includes(lb) || lb.includes(la)));
  };

  const findOpt = (sel, wanted) => {
    const opts = [...(sel?.options || [])].filter(o => o.value !== '' && !o.disabled);
    const wLower = norm(wanted).toLowerCase();
    return (
      opts.find(o => norm(o.text).toLowerCase() === wLower) ||
      opts.find(o => clean(o.text) === clean(wanted) || clean(o.value) === clean(wanted)) ||
      opts.find(o => loose(o.text) === loose(wanted) || loose(o.value) === loose(wanted)) ||
      opts.find(o => namesMatch(o.text, wanted))
    );
  };

  const cellParts = cell => {
    const clone = cell.cloneNode(true);
    clone.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
    return (clone.textContent || '')
      .split(/\r?\n/)
      .map(s => norm(s))
      .filter(Boolean);
  };

  const extract = (doc, wantedSubj) => {
    const form = doc.querySelector('#attendanceForm');
    const grid = form?.querySelector('table[id$="GridViewAttendanceMerged"]');
    if (!grid) return null;

    const subj = norm(form.querySelector('select[name="Selector.Subject"]')?.selectedOptions?.[0]?.text);
    const sec = norm(form.querySelector('select[name="Selector.Section"]')?.selectedOptions?.[0]?.text);
    if (!namesMatch(subj, wantedSubj) || !namesMatch(sec, section)) return null;

    const rawRows = [...grid.rows];
    const rows = rawRows.map(r => [...r.cells].map(c => norm(c.textContent)));
    const rowIdx = rows.findIndex(r => r[0] === roll);
    if (rowIdx === -1) return null;
    const row = rows[rowIdx];

    const hdrIdx = rows.findIndex(r => r.length === row.length && /roll/i.test(r[0]));
    if (hdrIdx === -1) return null;
    const headers = rows[hdrIdx];
    if (!/attended/i.test(headers[headers.length - 2]) || !/total/i.test(headers[headers.length - 1])) {
      return null;
    }

    const headerParts = [...rawRows[hdrIdx].cells].map(cellParts);
    return { headers, headerParts, row, subject: subj, section: sec };
  };

  const postForm = async (formEl, fieldName, value) => {
    const fd = new FormData(formEl);
    fd.set(fieldName, value);
    if (fd.has('__EVENTTARGET')) {
      fd.set('__EVENTTARGET', fieldName);
      fd.set('__EVENTARGUMENT', '');
    }
    const action = formEl.getAttribute('action') || location.href;
    const method = (formEl.getAttribute('method') || 'post').toLowerCase();
    const params = new URLSearchParams();
    for (const [k, v] of fd.entries()) {
      if (typeof v === 'string') params.append(k, v);
    }
    const isGet = method === 'get';
    const res = await fetch(isGet ? action.split('?')[0] + '?' + params : action, {
      method: method.toUpperCase(),
      credentials: 'same-origin',
      headers: isGet ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: isGet ? undefined : params.toString(),
    });
    return res.ok ? new DOMParser().parseFromString(await res.text(), 'text/html') : null;
  };

  const baseForm = document.querySelector('#attendanceForm');
  const subjSel = baseForm?.querySelector('select[name="Selector.Subject"]');
  if (!baseForm || !subjSel) {
    window.__oltDone = true;
    return;
  }

  const fetchOne = async (wantedSubj) => {
    try {
      const opt = findOpt(subjSel, wantedSubj);
      if (!opt) return { notStarted: true };

      const doc1 = await postForm(baseForm, 'Selector.Subject', opt.value);
      if (!doc1) return null;

      const direct = extract(doc1, wantedSubj);
      if (direct) return direct;

      const form1 = doc1.querySelector('#attendanceForm');
      const secSel = form1?.querySelector('select[name="Selector.Section"]');
      const secOpt = findOpt(secSel, section);
      if (!form1 || !secOpt) return null;

      const doc2 = await postForm(form1, 'Selector.Section', secOpt.value);
      return doc2 ? extract(doc2, wantedSubj) : null;
    } catch {
      return null;
    }
  };

  const results = await Promise.all(subjects.map(async s => [s, await fetchOne(s)]));
  for (const [s, data] of results) {
    if (data) window.__oltOut[s] = data;
  }
  window.__oltDone = true;
})();
"""


def run_step(page, term: str, section: str, username: str, subject: str = "", prep_only: bool = False):
    timeout = PREP_TIMEOUT if prep_only else SUBJECT_TIMEOUT
    deadline = time.monotonic() + timeout

    while time.monotonic() < deadline:
        try:
            res = page.run_js(
                STEP_JS, OLT_PROGRAM, term, subject, section, username, prep_only
            )
        except ContextLostError:
            time.sleep(0.1)
            continue

        if isinstance(res, dict):
            if res.get("error"):
                raise RuntimeError("Unexpected OLT destination")
            if res.get("challenge"):
                wait_portal(page, wait=CLOUDFLARE_WAIT)
                continue
            if res.get("notStarted") or res.get("ready") or "row" in res:
                return res
            time.sleep(0.15 if res.get("changed") else 0.08)
        else:
            time.sleep(0.1)

    if prep_only:
        raise PortalTimeoutError("Timed out loading Program/Term dropdowns")
    return {"notStarted": True}


def fetch_parallel(page, subjects: list, section: str, username: str) -> dict:
    try:
        page.run_js(PARALLEL_FETCH_JS, subjects, section, username)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if page.run_js("return window.__oltDone === true;"):
                return page.run_js("return window.__oltOut || {};") or {}
            time.sleep(0.05)
    except Exception:
        pass
    return {}


# ============================================================
# FORMAT ATTENDANCE RESPONSE (EXACT OLD API SCHEMA)
# ============================================================
def not_started_result() -> dict:
    return {
        "classes": [],
        "attended": 0,
        "total": 0,
        "percentage": None,
        "notStarted": True,
    }


def parse_integer(value) -> int:
    m = re.match(r"^\s*[+-]?\d+", str(value or ""))
    return int(m.group()) if m else 0


def parse_class_header(parts: list) -> dict:
    if len(parts) >= 3:
        return {"class": parts[0], "date": parts[1], "time": parts[2]}
    full_text = " ".join(parts).strip()
    m = re.search(r"(\d+)\s+(\d{2}-\d{2}-\d{2})\s+(\d{2}:\d{2})", full_text)
    if m:
        return {"class": m.group(1), "date": m.group(2), "time": m.group(3)}
    return {"class": full_text, "date": "", "time": ""}


def format_report(report: dict) -> dict:
    if not report or report.get("notStarted") or "row" not in report:
        return not_started_result()

    headers = report["headers"]
    header_parts = report.get("headerParts") or [[h] for h in headers]
    row = report["row"]

    if len(row) < 4 or len(headers) != len(row):
        return not_started_result()

    class_headers = header_parts[2:-2]
    if not class_headers:
        return not_started_result()

    attendance_values = []
    for parts, status in zip(class_headers, row[2:-2]):
        info = parse_class_header(parts)
        attendance_values.append({**info, "status": str(status or "").strip()})

    attended = parse_integer(row[-2])
    total = parse_integer(row[-1])
    percentage = f"{(attended / total) * 100:.2f}" if total else None

    return {
        "classes": attendance_values,
        "attended": attended,
        "total": total,
        "percentage": percentage,
    }


# ============================================================
# CORE SCRAPER
# ============================================================
def scrape_olt(username: str, password: str, section: str, term: str) -> dict:
    resolved_term = term if term in TERMS else "Term-II"
    subjects = TERMS[resolved_term]
    clean_section = str(section or "A").strip().upper()
    t0 = time.monotonic()

    page = launch_browser()
    try:
        login(page, username, password)
        del password

        page.get(ATTENDANCE_URL)
        wait_portal(page)

        run_step(page, resolved_term, clean_section, username, prep_only=True)
        fast = fetch_parallel(page, subjects, clean_section, username)

        results = {}
        fast_count = 0
        for subject in subjects:
            raw = fast.get(subject)
            if raw is not None:
                fast_count += 1
            else:
                raw = run_step(page, resolved_term, clean_section, username, subject=subject)
            results[subject] = format_report(raw)

        log(
            f"Fetch SUCCESS in {time.monotonic() - t0:.2f}s "
            f"(fast={fast_count}/{len(subjects)}, term={resolved_term})"
        )
        return {
            "success": True,
            "results": results,
            "section": clean_section,
            "term": resolved_term,
        }
    finally:
        try:
            page.quit()
        except Exception:
            pass


# ============================================================
# FASTAPI ROUTES
# ============================================================
@app.api_route("/", methods=["GET", "HEAD"])
def health():
    return {"ok": True, "service": "olt-camoufox-relay", "version": 3}


@app.post("/api/olt-fetch")
def olt_fetch(payload: FetchRequest, x_relay_secret: str = Header(default="")):
    expected = os.getenv("OLT_RELAY_SECRET", "")
    if expected and x_relay_secret != expected:
        raise HTTPException(status_code=401, detail="Unauthorized relay call")

    username = payload.username.strip()

    if not browser_lock.acquire(timeout=5):
        return JSONResponse(
            status_code=429,
            content={
                "code": "SERVER_BUSY",
                "error": "Attendance service is busy. Please try again shortly.",
            },
        )

    try:
        data = scrape_olt(username, payload.password, payload.section, payload.term)
        return JSONResponse(status_code=200, content=data)
    except Exception as err:
        log(f"Attendance request failed ({type(err).__name__})")
        if isinstance(err, ValueError) and str(err) == "INVALID_CREDS":
            return JSONResponse(
                status_code=400,
                content={"code": "INVALID_CREDS", "error": "Invalid OLT Credentials"},
            )

        code = "RELAY_ERROR"
        message = "OLT could not load the attendance form. Try opening attendance in OLT."
        if isinstance(err, CloudflareBlockError) or str(err).startswith("CLOUDFLARE_BLOCK:"):
            code = "CLOUDFLARE_BLOCK"
            message = "OLT requires interactive verification. Open the OLT portal to view attendance."
        elif isinstance(err, (PortalTimeoutError, TimeoutError)):
            code = "OLT_TIMEOUT"
            message = "OLT took too long to load. Please try again later or open OLT directly."

        return JSONResponse(status_code=502, content={"code": code, "error": message})
    finally:
        browser_lock.release()