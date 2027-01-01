from contextlib import asynccontextmanager
import json
import os
import re
import sys
import time
from urllib.parse import urlsplit

from DrissionPage import ChromiumOptions, ChromiumPage
from DrissionPage.errors import ContextLostError
from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from browser_pool import BrowserBusy, BrowserPool, LOGIN_FORM

# ============================================================
# CONFIGURATION
# ============================================================
BASE_URL = "https://olt.iimtrichy.ac.in"
LOGIN_URL = f"{BASE_URL}/default"
ATTENDANCE_URL = f"{BASE_URL}/SubjectAttendance"
OLT_PROGRAM = os.getenv("OLT_PROGRAM", "PGPM 2026-28")
RELAY_SERVICE_NAME = os.getenv("RELAY_SERVICE_NAME", "olt-camoufox-relay")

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
    "Term-III": [
        "Strategy",
        "Human Resources Management",
        "Indian Economy and Policy",
        "Legal Aspects of Business",
        "Management Accounting",
        "Operations Management",
        "Research for Marketing Decisions",
    ],
}

ELECTIVES = {
    "FMII": "Financial Markets, Institutions, and Instruments",
    "MLC": "Managerial Computing",
    "MGA": "Marketing Analytics",
    "SCP": "Supply Chain Planning",
}

CHALLENGES = (
    "just a moment",
    "attention required",
    "security verification",
    "access denied",
)

# Keep stylesheets & JS intact for Cloudflare and OLT scripts
BLOCKED_RESOURCE_PATTERNS = [
    "*.png", "*.jpg", "*.jpeg", "*.gif", "*.svg", "*.webp", "*.ico",
    "*.woff", "*.woff2", "*.ttf", "*.eot", "*.otf",
    "*.mp4", "*.webm", "*.mp3",
]

CLOUDFLARE_WAIT = 15
FIRST_SUBJECT_TIMEOUT = 22
SUBJECT_TIMEOUT = 10
REOPEN_TIMEOUT = 8
PARALLEL_TIMEOUT = 18
# Leave headroom for browser cleanup and the Node relay's 110-second HTTP limit.
REPORT_DEADLINE = 95
try:
    MAX_CONCURRENT = int(os.getenv("OLT_MAX_CONCURRENT", "2"))
except ValueError:
    MAX_CONCURRENT = 2


class Elective(BaseModel):
    code: str
    group: str


class FetchRequest(BaseModel):
    username: str
    password: str
    section: str = "A"
    term: str = "Term-II"
    elective: Elective | None = None


class CloudflareBlockError(RuntimeError):
    """Raised when Cloudflare verification blocks headless retrieval."""


class PortalTimeoutError(TimeoutError):
    """Raised when OLT takes too long to respond."""


def log(msg: str):
    print(f"[OLT-Relay] {msg}", flush=True)


# ============================================================
# WARM CHROMIUM AND DISPOSABLE STUDENT CONTEXTS
# ============================================================
def launch_browser():
    opts = ChromiumOptions()
    opts.auto_port()
    opts.headless(True)
    opts.no_imgs(True)
    opts.mute(True)
    opts.set_argument("--window-size", "1366,900")
    opts.set_argument("--disable-extensions")
    opts.set_argument("--no-first-run")
    opts.set_argument("--disable-background-networking")

    chrome_path = os.getenv("CHROME_PATH") or os.getenv("CHROMIUM_PATH")
    if chrome_path:
        opts.set_browser_path(chrome_path)

    if sys.platform.startswith("linux"):
        opts.set_argument("--no-sandbox")
        opts.set_argument("--disable-dev-shm-usage")
        opts.set_argument("--disable-gpu")
        opts.set_argument("--disable-software-rasterizer")

    page = ChromiumPage(opts)
    try:
        configure_page(page)
        return page
    except Exception:
        page.quit()
        raise


def configure_page(page):
    page.set.timeouts(base=10, page_load=20, script=8)
    page.set.load_mode.eager()

    try:
        ua = page.run_js("return navigator.userAgent;", timeout=4) or ""
        if "HeadlessChrome" in ua:
            page.run_cdp(
                "Network.setUserAgentOverride",
                userAgent=ua.replace("HeadlessChrome", "Chrome"),
            )
    except Exception:
        pass

    try:
        page.run_cdp("Network.enable")
        page.run_cdp("Network.setBlockedURLs", urls=BLOCKED_RESOURCE_PATTERNS)
    except Exception:
        pass


def preload_login(page):
    page.get(LOGIN_URL, retry=0, timeout=15)
    wait_portal(page, wait=10)
    if not page.run_js(LOGIN_FORM, timeout=3):
        raise RuntimeError("Login form unavailable")


pool = BrowserPool(launch_browser, configure_page, preload_login, log, MAX_CONCURRENT)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    pool.start()
    try:
        yield
    finally:
        pool.stop()


app = FastAPI(lifespan=lifespan)


# ============================================================
# PORTAL STATUS & FAST LOGIN
# ============================================================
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

        time.sleep(0.08)


SUBMIT_LOGIN_JS = r"""
const [username, password] = arguments;
if (document.querySelector('#signOffForm, #studdetForm, #attendanceForm')) {
  return 'already_signed_in';
}
const user = document.querySelector('#UserName');
const pwd = document.querySelector('#Password');
const btn = (
  document.querySelector('button[formaction*="handler=Login"], input[type="submit"][formaction*="handler=Login"]') ||
  [...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === 'Login') ||
  document.querySelector('input[type="submit"][value="Login"]')
);
if (!user || !pwd || !btn) return 'missing';

const form = btn.form;
if (!form) return 'bad_form';
const target = new URL(btn.getAttribute('formaction') || form.action, document.baseURI);
const method = (btn.getAttribute('formmethod') || form.method || '').toLowerCase();
if (target.origin !== location.origin || target.pathname.toLowerCase() !== '/default' || method !== 'post') {
  return 'bad_form';
}

const setVal = (el, val) => {
  el.focus();
  el.value = val;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
};
setVal(user, username);
setVal(pwd, password);
btn.click();
return 'submitted';
"""

LOGIN_STATUS_JS = r"""
if (location.protocol !== 'https:' || location.hostname !== 'olt.iimtrichy.ac.in') {
  return 'bad_url';
}
const title = (document.title || '').toLowerCase();
if (['just a moment', 'attention required', 'security verification', 'access denied']
    .some(x => title.includes(x))) {
  return 'challenge';
}
if (document.querySelector('#signOffForm, #studdetForm, #attendanceForm')) {
  return 'signed_in';
}
const busy = window.Sys?.WebForms?.PageRequestManager?.getInstance()?.get_isInAsyncPostBack();
if (document.readyState !== 'complete' || busy || window.jQuery?.active) {
  return 'waiting';
}
const errEls = document.querySelectorAll(
  '.validation-summary-errors, .text-danger, .alert-danger, ' +
  '[role="alert"], .field-validation-error, #lblMsg, #lblError'
);
const errText = [...errEls].map(e => e.innerText || '').join(' ');
if (/invalid|incorrect|wrong|failed|mismatch/i.test(errText)) {
  return 'invalid';
}
const body = document.body?.innerText || '';
if (/invalid\s+(user\s*name|password|credentials|login)|incorrect\s+(user\s*name|password)|login\s+failed/i.test(body)) {
  return 'invalid';
}
return 'waiting';
"""


def login(page, username: str, password: str, warm: bool) -> tuple[float, float]:
    t0 = time.monotonic()
    if not warm or page.url != LOGIN_URL:
        page.get(LOGIN_URL, retry=1, timeout=20)
    wait_portal(page)

    # Wait briefly for #UserName if eager load returned before DOM settled
    submit_state = "missing"
    wait_form_deadline = time.monotonic() + 10
    while time.monotonic() < wait_form_deadline:
        try:
            submit_state = page.run_js(SUBMIT_LOGIN_JS, username, password, timeout=4)
        except (ContextLostError, TimeoutError):
            time.sleep(0.08)
            continue

        if submit_state == "already_signed_in":
            raise RuntimeError("Unexpected signed-in browser context")
        if submit_state != "missing":
            break
        time.sleep(0.06)

    if submit_state == "bad_form":
        raise RuntimeError("Unexpected OLT login form destination")
    if submit_state != "submitted":
        wait_portal(page, wait=3)
        raise RuntimeError("OLT login form elements not found")

    t_get = time.monotonic() - t0
    t_post_start = time.monotonic()

    time.sleep(0.12)
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        try:
            state = page.run_js(LOGIN_STATUS_JS, timeout=4)
        except (ContextLostError, TimeoutError):
            time.sleep(0.08)
            continue

        if state == "signed_in":
            return t_get, time.monotonic() - t_post_start
        if state == "invalid":
            raise ValueError("INVALID_CREDS")
        if state == "bad_url":
            raise RuntimeError("Unexpected OLT destination")
        if state == "challenge":
            wait_portal(page, wait=CLOUDFLARE_WAIT)
            continue

        time.sleep(0.07)

    raise PortalTimeoutError("OLT login timed out")


# ============================================================
# JS: DROPDOWN STEPPER WITH REQUEST RECORDER
# ============================================================
REPORT_JS = r"""
// OLT puts "No Data" either under the form or in a merged table cell.
const emptyReportMarker = (doc, grid) => {
  const empty = text => /^no\s+(?:data|records|attendance)(?:\s+(?:found|available))?[.!]?$/i.test(text.trim());
  // Don't let a separate message override a report with actual class rows.
  if (grid && [...grid.rows].some(r => r.cells.length >= 2 && r.querySelector('td') &&
      !/roll/i.test(r.cells[0].textContent))) return false;
  if (doc === document) {
    if (!doc.body.innerText.split(/\r?\n/).some(empty)) return null;
    const nodes = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    while (nodes.nextNode()) {
      const node = nodes.currentNode;
      if (empty(node.data) && node.parentElement.getClientRects().length) return node;
    }
    return null;
  }
  // Keep the actual text node so a previous course's message cannot finish a new lookup.
  const el = [...doc.querySelectorAll('td, div, span, p, label, strong')].find(el =>
    !el.children.length && empty(el.textContent) &&
    !el.closest('[hidden], [aria-hidden="true"], [style*="display:none"], [style*="display: none"]'));
  return el?.firstChild;
};

// At the start of a term the portal can return the class roster with
// no Attended/Total columns. Once the requested row and header are present,
// let format_report interpret them, including for parallel HTML responses.
const readGrid = (grid, roll) => {
  const norm = value => value.replace(/\s+/g, ' ').trim();
  const rawRows = [...grid.rows];
  const rows = rawRows.map(r => [...r.cells].map(c => norm(c.textContent)));
  const row = rows.find(r => r[0] === roll);
  if (!row) {
    if (rows.some(r => /roll/i.test(r[0]) && /total/i.test(r.at(-1))) &&
        rows.some(r => /^\d+$/.test(r[0]))) return { unmatched: true };
    return { wait: true, reason: 'student_row' };
  }
  const idx = rows.findIndex(r => r.length === row.length && /roll/i.test(r[0]));
  if (idx < 0 || row.length < 2) return { wait: true, reason: 'header' };
  const headerParts = [...rawRows[idx].cells].map(cell => {
    const clone = cell.cloneNode(true);
    clone.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
    return clone.textContent.split(/\r?\n/).map(norm).filter(Boolean);
  });
  return { headers: rows[idx], headerParts, row };
};
"""

STEP_JS = r"""
const [program, term, subject, section, roll, recordTraffic] = arguments;

if (location.protocol !== 'https:' || location.hostname !== 'olt.iimtrichy.ac.in') {
  return { error: 'UNEXPECTED_URL' };
}

const title = (document.title || '').toLowerCase();
if (['just a moment', 'attention required', 'security verification', 'access denied']
    .some(x => title.includes(x))) {
  return { challenge: true };
}

const installRecorder = () => {
  if (window.__oltHooked) return;
  window.__oltHooked = true;

  const save = entry => {
    if (!window.__oltRecording) return;
    const step = window.__oltStep || sessionStorage.getItem('__oltStep');
    if (step !== 'Subject' && step !== 'Section') return;
    try {
      // A background request after the change must not replace the report request.
      const url = new URL(entry.url, location.href);
      if (url.origin !== location.origin || !/attendance|subject|section/i.test(url.pathname + url.search + entry.body)) return;
      const list = JSON.parse(sessionStorage.getItem('__oltRec') || '[]');
      list.push({ ...entry, step });
      sessionStorage.setItem('__oltRec', JSON.stringify(list.slice(-12)));
    } catch {}
  };

  const formBody = (formEl, submitter) => {
    const fd = new FormData(formEl);
    if (submitter?.name) fd.append(submitter.name, submitter.value || '');
    const p = new URLSearchParams();
    for (const [k, v] of fd.entries()) if (typeof v === 'string') p.append(k, v);
    return p.toString();
  };

  const origSubmit = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function() {
    try {
      const url = this.getAttribute('action') || location.href;
      const method = (this.getAttribute('method') || this.method || 'GET').toUpperCase();
      save({ kind: 'form', url, method, headers: {}, body: formBody(this) });
    } catch {}
    return origSubmit.apply(this, arguments);
  };

  document.addEventListener('submit', e => {
    try {
      const f = e.target;
      const s = e.submitter;
      const url = s?.getAttribute('formaction') || f.getAttribute('action') || location.href;
      const method = (s?.getAttribute('formmethod') || f.getAttribute('method') || f.method || 'GET').toUpperCase();
      save({ kind: 'submit', url, method, headers: {}, body: formBody(f, s) });
    } catch {}
  }, true);

  const origFetch = window.fetch;
  window.fetch = function(input, init = {}) {
    try {
      const url = typeof input === 'string' ? input : (input?.url || '');
      const method = (init.method || input?.method || 'GET').toUpperCase();
      const headers = {};
      if (init.headers) new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
      let body = '';
      if (typeof init.body === 'string') body = init.body;
      else if (init.body instanceof URLSearchParams) body = init.body.toString();
      else if (init.body instanceof FormData) {
        const p = new URLSearchParams();
        for (const [k, v] of init.body.entries()) if (typeof v === 'string') p.append(k, v);
        body = p.toString();
      }
      save({ kind: 'fetch', url, method, headers, body });
    } catch {}
    return origFetch.apply(this, arguments);
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSetHdr = XMLHttpRequest.prototype.setRequestHeader;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function(method, url) {
    this.__oltMeta = { method: String(method || 'GET').toUpperCase(), url: String(url || ''), headers: {} };
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.setRequestHeader = function(k, v) {
    if (this.__oltMeta) this.__oltMeta.headers[k] = v;
    return origSetHdr.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function(body) {
    try {
      if (this.__oltMeta) {
        let b = '';
        if (typeof body === 'string') b = body;
        else if (body instanceof URLSearchParams) b = body.toString();
        else if (body instanceof FormData) {
          const p = new URLSearchParams();
          for (const [k, v] of body.entries()) if (typeof v === 'string') p.append(k, v);
          b = p.toString();
        }
        save({ kind: 'xhr', ...this.__oltMeta, body: b });
      }
    } catch {}
    return origSend.apply(this, arguments);
  };
};

""" + REPORT_JS + r"""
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

const waitFor = reason => ({ wait: true, reason });
const form = document.querySelector('#attendanceForm');
if (!form) return waitFor('form');

// Background requests can outlive the report. Wait for the actual controls
// and a fresh table/message, not a page-wide network idle signal.
const busy = window.Sys?.WebForms?.PageRequestManager?.getInstance()?.get_isInAsyncPostBack();
const elapsed = Date.now() - (window.__changedAt || 0);
if (document.readyState === 'loading' || busy || elapsed < 200 ||
    (window.jQuery?.active && elapsed < 1500)) return waitFor('refresh');

const field = n => form.querySelector(`select[name="Selector.${n}"]`);
const selected = f => norm(f?.selectedOptions?.[0]?.text);
const tables = [...document.querySelectorAll('table[id$="GridViewAttendanceMerged"]')];
const visible = tables.find(table => table.getClientRects().length);
const empty = emptyReportMarker(document, visible);
// A responsive layout can hide the original table. Only use it if it is
// unambiguous and the current report doesn't explicitly say "No Data".
const grid = visible || (!empty && tables.length === 1 && form.contains(tables[0]) ? tables[0] : null);

const steps = [
  ['Program', field('Program'), program],
  ['Term', field('Term'), term],
  ['Subject', field('Subject'), subject],
  ['Section', field('Section'), section],
];

for (const [label, f, wanted] of steps) {
  if (!f || f.disabled) return waitFor(label);
  // A partial name match can confuse Term I with Term III or A with a placeholder.
  const opts = [...f.options].filter(o => o.value !== '' && !o.disabled);
  let opt;
  if (label === 'Term') {
    const number = {'Term-I': '1', 'Term-II': '2', 'Term-III': '3'}[wanted];
    opt = opts.find(o => [clean(wanted), 'term'+number].includes(clean(o.text))) ||
          opts.find(o => clean(o.value) === clean(wanted));
  } else if (label === 'Section') {
    const matches = v => clean(v).replace(/^(section|sec|group|grp)/, '') === clean(wanted);
    opt = opts.find(o => matches(o.text)) || opts.find(o => matches(o.value));
  } else {
    opt = findOpt(f, wanted);
  }
  if (!opt) {
    // The previous term's subject options can still be present during a postback.
    if (elapsed < 2500) return waitFor(label);
    const validOpts = [...f.options].filter(o => o.value !== '');
    if ((label === 'Subject' || label === 'Section') && validOpts.length > 0) {
      return { notStarted: true };
    }
    return waitFor(label);
  }
  if (f.selectedIndex === opt.index) continue;
  window.__oltRecording = recordTraffic;
  if (recordTraffic) {
    installRecorder();
    window.__oltStep = label;
    try { sessionStorage.setItem('__oltStep', label); } catch {}
  }
  window.__oldGrid = grid ? [grid, grid.innerHTML] : null;
  window.__oldEmpty = empty;
  window.__changedAt = Date.now();
  f.selectedIndex = opt.index;
  f.dispatchEvent(new Event('change', { bubbles: true }));
  return { changed: true };
}

const old = window.__oldGrid;
if (empty && empty !== window.__oldEmpty) {
  return { notStarted: true, subjectValue: field('Subject').value, sectionValue: field('Section').value };
}
if (!grid || grid.rows.length < 2) return waitFor(empty ? 'previous_message' : 'table');

if (old && old[0] === grid && old[1] === grid.innerHTML) return waitFor('previous_table');

const report = readGrid(grid, roll);
if (!report.row) return report;
const subjField = field('Subject');
const secField = field('Section');
return {
  ...report,
  subject: selected(subjField),
  section: selected(secField),
  subjectValue: subjField?.value || '',
  sectionValue: secField?.value || '',
};
"""


# ============================================================
# JS: BOUNDED PARALLEL REPLAY IN THE STUDENT'S ISOLATED TAB
# ============================================================
PARALLEL_REPLAY_FN = r"""({ subjects, section, roll, firstSubjVal, firstSecVal, budgetMs }) => {
  const reports = [];
  const diag = [];
  const batch = new AbortController();
  let notify;
  const timer = setTimeout(() => {
    diag.push('parallel_deadline');
    finish();
  }, budgetMs);

  function finish() {
    clearTimeout(timer);
    batch.abort();
    notify?.();
  }

  async function run() {
""" + REPORT_JS + r"""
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

    const selectedText = sel => {
      if (!sel) return '';
      const opt = sel.selectedOptions?.[0] || [...sel.options].find(o => o.hasAttribute('selected'));
      return norm(opt?.text);
    };

    const extractHtml = (text, wantedSubj) => {
      if (!text || !/GridViewAttendanceMerged|no\s+(data|records|attendance)/i.test(text)) return null;
      const doc = new DOMParser().parseFromString(text, 'text/html');
      const grid = doc.querySelector('table[id$="GridViewAttendanceMerged"]');

      const subjSel = doc.querySelector('select[name="Selector.Subject"]');
      const secSel = doc.querySelector('select[name="Selector.Section"]');
      const subj = subjSel ? selectedText(subjSel) : wantedSubj;
      const sec = secSel ? selectedText(secSel) : section;
      if (subjSel && subj && !namesMatch(subj, wantedSubj)) return null;
      const sectionMatches = clean(sec).replace(/^(section|sec|group|grp)/, '') === clean(section);
      if (secSel && !sectionMatches) return null;

      // A subject-only response can be an intermediate form with no section.
      // Fall back to the live page unless both requested filters are confirmed.
      const filtersConfirmed = subjSel && secSel && clean(subj) === clean(wantedSubj) && sectionMatches;
      if (filtersConfirmed && emptyReportMarker(doc, grid)) {
        return { notStarted: true };
      }
      if (!grid || grid.rows.length < 2) return null;

      const report = readGrid(grid, roll);
      if (!report.row) return null;
      if (!filtersConfirmed && report.row.length === 2) return null;
      return { ...report, subject: subj || wantedSubj, section: sec || section };
    };

    const extractTokens = (text) => {
      const tokens = {};
      if (!text) return tokens;
      const doc = new DOMParser().parseFromString(text, 'text/html');
      for (const name of ['__RequestVerificationToken', '__VIEWSTATE', '__VIEWSTATEGENERATOR', '__EVENTVALIDATION']) {
        const inp = doc.querySelector(`input[name="${name}"]`);
        if (inp?.value) tokens[name] = inp.value;
      }
      const deltaRe = /(?:^|\|)hiddenField\|([^|]*)\|([^|]*)/g;
      let m;
      while ((m = deltaRe.exec(text)) !== null) tokens[m[1]] = m[2];
      return tokens;
    };

    const findSectionFromResp = (text) => {
      if (!text) return null;
      const trimmed = text.trim();
      if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed);
          const arr = Array.isArray(parsed) ? parsed : (parsed.sections || parsed.data || parsed.items || []);
          for (const item of arr) {
            if (typeof item === 'string' && namesMatch(item, section)) return item;
            if (item && typeof item === 'object') {
              const label = item.text ?? item.Text ?? item.name ?? item.Name ?? item.label ?? item.value ?? item.Value;
              const val = item.value ?? item.Value ?? item.id ?? item.Id ?? label;
              if (namesMatch(label, section) || namesMatch(val, section)) return String(val);
            }
          }
        } catch {}
      }
      const doc = new DOMParser().parseFromString(text, 'text/html');
      const secOpt = findOpt(doc.querySelector('select[name="Selector.Section"]'), section);
      return secOpt ? secOpt.value : null;
    };

    const safeHeaders = (hdrs, isPost) => {
      const res = {};
      const allow = new Set(['content-type', 'x-requested-with', 'x-microsoftajax', 'requestverificationtoken', 'accept']);
      for (const [k, v] of Object.entries(hdrs || {})) {
        if (allow.has(k.toLowerCase())) res[k] = v;
      }
      if (isPost && !Object.keys(res).some(k => k.toLowerCase() === 'content-type')) {
        res['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
      }
      return res;
    };

    const sendRec = async (rec, newSubjVal, newSecVal, extraTokens = {}) => {
      const url = new URL(rec.url || location.href, location.href);
      const method = (rec.method || 'GET').toUpperCase();
      const isPost = method !== 'GET' && method !== 'HEAD';

      const rewriteParams = (params) => {
        if (newSubjVal != null) {
          if (params.has('Selector.Subject')) params.set('Selector.Subject', newSubjVal);
          else {
            for (const [k, v] of [...params.entries()]) {
              if (firstSubjVal && v === firstSubjVal) params.set(k, newSubjVal);
            }
          }
        }
        if (newSecVal != null) {
          if (params.has('Selector.Section')) params.set('Selector.Section', newSecVal);
          else {
            for (const [k, v] of [...params.entries()]) {
              if (firstSecVal && v === firstSecVal) params.set(k, newSecVal);
            }
          }
        }
        for (const [k, v] of Object.entries(extraTokens)) {
          if (v && params.has(k)) params.set(k, v);
        }
      };

      rewriteParams(url.searchParams);

      let bodyStr;
      if (isPost) {
        const ct = Object.entries(rec.headers || {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] || '';
        if (ct.includes('application/json') && rec.body) {
          try {
            const obj = JSON.parse(rec.body);
            for (const k of Object.keys(obj)) {
              if (newSubjVal != null && (k === 'Selector.Subject' || obj[k] === firstSubjVal)) obj[k] = newSubjVal;
              if (newSecVal != null && (k === 'Selector.Section' || obj[k] === firstSecVal)) obj[k] = newSecVal;
            }
            bodyStr = JSON.stringify(obj);
          } catch { bodyStr = rec.body; }
        } else {
          const params = new URLSearchParams(rec.body || '');
          rewriteParams(params);
          bodyStr = params.toString();
        }
      }

      batch.signal.throwIfAborted();
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 7000);
      try {
        const res = await fetch(url.href, {
          method,
          credentials: 'same-origin',
          signal: AbortSignal.any([batch.signal, ac.signal]),
          headers: safeHeaders(rec.headers, isPost),
          body: isPost ? bodyStr : undefined,
        });
        const text = res.ok ? await res.text() : '';
        return { status: res.status, ok: res.ok, text };
      } finally {
        clearTimeout(timer);
      }
    };

    let recs = [];
    try { recs = JSON.parse(sessionStorage.getItem('__oltRec') || '[]'); } catch {}

    const baseForm = document.querySelector('#attendanceForm');
    const subjSel = baseForm?.querySelector('select[name="Selector.Subject"]');
    if (!subjSel) {
      diag.push('no_subj_sel');
      return;
    }

    let recSec = [...recs].reverse().find(r => r.step === 'Section');
    const recSubj = [...recs].reverse().find(r => r.step === 'Subject');

    // If URL query already encodes the filters (GET navigation), synthesize a GET rec
    if (!recSec && location.search && (location.search.includes('Subject') || location.search.includes(firstSubjVal))) {
      recSec = { kind: 'url', method: 'GET', url: location.href, headers: {}, body: '' };
    }

    if (!recSec && !recSubj) {
      const subAttr = (subjSel.getAttribute('onchange') || '').slice(0, 40);
      const secAttr = (baseForm.querySelector('select[name="Selector.Section"]')?.getAttribute('onchange') || '').slice(0, 40);
      diag.push(`no_rec(sub=${subAttr};sec=${secAttr})`);
      return;
    }

    const describeRec = (tag, r) => {
      if (!r) return '';
      const u = new URL(r.url || location.href, location.href);
      const qKeys = [...new Set([...u.searchParams.keys()])].join('+');
      return `${tag}:${r.kind}:${r.method}:${u.pathname}${qKeys ? '?' + qKeys : ''}`;
    };

    const liveTokens = extractTokens(document.documentElement.innerHTML);

    const fetchOne = async (wantedSubj) => {
      try {
        const opt = findOpt(subjSel, wantedSubj);
        if (!opt) return null;

        if (recSec) {
          const r1 = await sendRec(recSec, opt.value, firstSecVal, liveTokens);
          if (r1.ok) {
            const hit = extractHtml(r1.text, wantedSubj);
            if (hit) return hit;
          } else {
            diag.push(`sec_http_${r1.status}`);
          }
        }

        if (recSubj) {
          const rSub = await sendRec(recSubj, opt.value, null, liveTokens);
          if (!rSub.ok) {
            diag.push(`sub_http_${rSub.status}`);
            return null;
          }
          const direct = extractHtml(rSub.text, wantedSubj);
          if (direct) return direct;

          if (recSec) {
            const nextTokens = { ...liveTokens, ...extractTokens(rSub.text) };
            const nextSecVal = findSectionFromResp(rSub.text) || firstSecVal;
            const rSec = await sendRec(recSec, opt.value, nextSecVal, nextTokens);
            if (!rSec.ok) {
              diag.push(`sec2_http_${rSec.status}`);
              return null;
            }
            const hit2 = extractHtml(rSec.text, wantedSubj);
            if (hit2) return hit2;
            diag.push('no_grid');
          }
        }
        return null;
      } catch (e) {
        if (!batch.signal.aborted) diag.push(e?.name || 'err');
        return null;
      }
    };

    // The initial live-page lookup already supplied the request template.
    // A miss belongs to that subject only and never gates the rest of the queue.
    const queue = [...subjects];
    const worker = async () => {
      while (queue.length && !batch.signal.aborted) {
        const subject = queue.shift();
        const data = await fetchOne(subject);
        if (data && !batch.signal.aborted) {
          reports.push([subject, data]);
          notify?.();
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
    if (!reports.length && !batch.signal.aborted) {
      diag.push('replay_miss', [describeRec('sub', recSubj), describeRec('sec', recSec)].filter(Boolean).join('|'));
    }
  }

  run().catch(e => diag.push('js_' + (e?.name || 'err'))).finally(finish);
  // CDP holds this function by reference for this fetch only. The caller
  // acknowledges reports by offset, so a lost reply can be read again.
  return async (offset, cancel) => {
    if (cancel) finish();
    if (!batch.signal.aborted && reports.length === offset) {
      await new Promise(resolve => { notify = resolve; });
    }
    return { out: Object.fromEntries(reports.slice(offset)), done: batch.signal.aborted, diag };
  };
}"""


def run_step(
    page,
    term: str,
    section: str,
    username: str,
    subject: str,
    record_traffic: bool = False,
    timeout: float = SUBJECT_TIMEOUT,
):
    deadline = time.monotonic() + timeout
    reason = "page"

    while time.monotonic() < deadline:
        try:
            res = page.run_js(
                STEP_JS, OLT_PROGRAM, term, subject, section, username, record_traffic,
                timeout=4,
            )
        except (ContextLostError, TimeoutError):
            reason = "navigation"
            time.sleep(0.06)
            continue

        if isinstance(res, dict):
            if res.get("error"):
                raise RuntimeError("Unexpected OLT destination")
            if res.get("challenge"):
                wait_portal(page, wait=CLOUDFLARE_WAIT)
                continue
            if res.get("notStarted") or res.get("unmatched") or "row" in res:
                return res
            reason = res.get("reason", "refresh")
            time.sleep(0.08 if res.get("changed") else 0.04)
        else:
            time.sleep(0.05)

    return {"timedOut": True, "reason": reason}


def fetch_parallel(
    page,
    subjects: list,
    section: str,
    username: str,
    first_subj_val: str,
    first_sec_val: str,
) -> tuple[dict, list]:
    if not subjects:
        return {}, []
    reports, diag = {}, []
    handle = None
    deadline = time.monotonic() + PARALLEL_TIMEOUT

    def collect(timeout, cancel=False):
        response = page.run_cdp(
            "Runtime.callFunctionOn",
            objectId=handle,
            functionDeclaration="function(offset, cancel) { return this(offset, cancel); }",
            arguments=[{"value": len(reports)}, {"value": cancel}],
            awaitPromise=True, returnByValue=True, _timeout=timeout,
        )
        value = response.get("result", {}).get("value")
        if not isinstance(value, dict) or not isinstance(value.get("out"), dict):
            raise ValueError("Invalid replay response")
        reports.update(value["out"])
        if value.get("done"):
            diag.extend(value.get("diag", []))
            return True
        return False

    try:
        payload = json.dumps({
            "subjects": subjects,
            "section": section,
            "roll": username,
            "firstSubjVal": first_subj_val,
            "firstSecVal": first_sec_val,
            # Let Chromium abort pending requests and send its final reports
            # before the outer CDP deadline, even if no more subjects finish.
            "budgetMs": max(1, int(PARALLEL_TIMEOUT * 1000) - 500),
        })
        res = page.run_cdp(
            "Runtime.evaluate",
            expression=f"({PARALLEL_REPLAY_FN})({payload})",
            returnByValue=False,
            _timeout=PARALLEL_TIMEOUT,
        )
        handle = res.get("result", {}).get("objectId")
        if not handle or res.get("exceptionDetails"):
            return {}, ["replay_start_failed"]
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("Parallel replay deadline")
            if collect(remaining):
                break
    except Exception as err:
        diag.append(f"replay_{type(err).__name__}")
        if handle:
            # The previous CDP reply might have been lost. Stop the workers
            # and drain any unacknowledged reports before using the live form.
            try:
                collect(1, cancel=True)
            except Exception:
                pass  # A lost tab cannot invalidate reports already received.
    finally:
        if handle:
            try:
                page.run_cdp("Runtime.releaseObject", objectId=handle, _timeout=1)
            except Exception:
                pass  # Closing the isolated context also releases its handles.
    return reports, diag


# ============================================================
# FORMAT ATTENDANCE RESPONSE
# ============================================================
def not_started_result() -> dict:
    return {
        "classes": [],
        "attended": 0,
        "total": 0,
        "percentage": None,
        "notStarted": True,
    }


def parse_class_header(parts: list) -> dict:
    if len(parts) >= 3:
        return {"class": parts[0], "date": parts[1], "time": parts[2]}
    full_text = " ".join(parts).strip()
    m = re.search(r"(\d+)\s+(\d{2}-\d{2}-\d{2})\s+(\d{2}:\d{2})", full_text)
    if m:
        return {"class": m.group(1), "date": m.group(2), "time": m.group(3)}
    return {"class": full_text, "date": "", "time": ""}


def format_report(report: dict) -> dict:
    if report and (report.get("timedOut") or report.get("unmatched")):
        reason = "timedOut" if report.get("timedOut") else "unmatched"
        return {**not_started_result(), "notStarted": False, reason: True}
    if not report or report.get("notStarted") or "row" not in report:
        return not_started_result()

    headers = report["headers"]
    header_parts = report.get("headerParts") or [[h] for h in headers]
    row = report["row"]

    unreadable = {**not_started_result(), "notStarted": False, "unreadable": True}
    if len(row) < 2 or len(headers) != len(row) or len(header_parts) != len(row):
        return unreadable

    # After roll and name, OLT may have no columns yet, individual marks,
    # or marks with summary columns. Never treat the last two marks as totals.
    labels = [str(h).lower().strip() for h in headers]
    columns = [i for i in range(2, len(headers)) if not re.search(r"section|group", labels[i])]
    attended_col = next((i for i in columns if "attended" in labels[i] or "present" in labels[i]), None)
    total_col = next((i for i in columns if "total" in labels[i] and i != attended_col), None)
    sessions = [i for i in columns if i not in (attended_col, total_col)
                and not re.search(r"percent|%|absent", labels[i])]
    cells = [str(value).strip() for value in row]
    if all(re.fullmatch(r"(?:[-–—]|0+(?:\.0+)?%?|n/?a)?", cells[i], re.I) for i in columns):
        return not_started_result()

    marks = {"p": "P", "present": "P", "a": "A", "absent": "A"}
    if attended_col is not None and total_col is not None:
        if not all(cells[i].isdecimal() for i in (attended_col, total_col)):
            return unreadable
        attended, total = int(cells[attended_col]), int(cells[total_col])
        if total <= 0 or attended > total:
            return unreadable
    else:
        # Without totals only count explicit marks. Blank future sessions
        # are not absences, and unfamiliar values must not become zeroes.
        sessions = [i for i in sessions if cells[i] not in ("", "-", "–", "—")]
        if not sessions or any(cells[i].lower() not in marks or
                               not re.search(r"\d|class|session|attendance", labels[i]) for i in sessions):
            return unreadable
        total = len(sessions)
        attended = sum(marks[cells[i].lower()] == "P" for i in sessions)
        for col, count in ((attended_col, attended), (total_col, total)):
            if col is not None and cells[col] and cells[col] != str(count):
                return unreadable

    attendance_values = [
        {**parse_class_header(header_parts[i]), "status": marks.get(cells[i].lower(), cells[i])}
        for i in sessions
    ]

    return {
        "classes": attendance_values,
        "attended": attended,
        "total": total,
        "percentage": f"{(attended / total) * 100:.2f}",
    }


# ============================================================
# CORE SCRAPER
# ============================================================
def open_attendance(page, *, recovery=False):
    page.get(ATTENDANCE_URL, retry=0 if recovery else 1, timeout=REOPEN_TIMEOUT if recovery else 20)
    wait_portal(page)
    try:
        page.run_js("sessionStorage.removeItem('__oltRec'); sessionStorage.removeItem('__oltStep');", timeout=3)
    except (ContextLostError, TimeoutError):
        pass


def scrape_olt(username: str, password: str, section: str, term: str, state: dict, elective: Elective | None = None) -> dict:
    resolved_term = term if term in TERMS else "Term-II"
    subjects = TERMS[resolved_term]
    clean_section = str(section or "A").strip().upper()

    t0 = time.monotonic()
    state["stage"] = "browser"
    with pool.checkout(username) as (page, warm):
        t_browser = time.monotonic()
        state["stage"] = "login"
        t_login_get, t_login_post = login(page, username, password, warm)
        del password
        t_login = time.monotonic()

        state["stage"] = "nav"
        open_attendance(page)
        t_nav = time.monotonic()
        deadline = t0 + REPORT_DEADLINE
        recovered = False
        results = {}

        def read_subject(subject, group, *, record=False, timeout=SUBJECT_TIMEOUT):
            nonlocal recovered

            def attempt(limit):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return {"timedOut": True, "reason": "deadline"}
                return run_step(page, resolved_term, group, username, subject=subject,
                                record_traffic=record, timeout=min(limit, remaining))

            raw = attempt(timeout)
            if not raw.get("timedOut"):
                return raw
            reason = raw.get("reason", "unknown")
            log(f"Report timeout stage={state['stage']} term={resolved_term} subject={subject} wait={reason}")
            # Reset a stalled form once per fetch, preserving the authenticated tab
            # and any completed reports. Never repeat the student's login.
            if recovered or deadline - time.monotonic() < REOPEN_TIMEOUT + SUBJECT_TIMEOUT:
                return raw
            recovered = True
            try:
                open_attendance(page, recovery=True)
            except (ContextLostError, TimeoutError):
                if not results:
                    raise PortalTimeoutError("Could not reload attendance form")
                return raw
            retry = attempt(SUBJECT_TIMEOUT)
            if retry.get("timedOut") and retry.get("reason") == reason and reason in (
                "form", "Program", "Term", "navigation", "refresh"
            ) and not results:
                raise PortalTimeoutError("Attendance form did not recover")
            return retry

        state["stage"] = "seed"
        first_subj_val = ""
        first_sec_val = ""
        remaining = []

        for idx, subject in enumerate(subjects):
            raw = read_subject(
                subject, clean_section, record=True,
                timeout=FIRST_SUBJECT_TIMEOUT if idx == 0 else SUBJECT_TIMEOUT,
            )
            results[subject] = format_report(raw)
            # An explicit empty report still confirms both filter values.
            # Probe the remaining courses independently, including on day one.
            if raw and ("row" in raw or (raw.get("subjectValue") and raw.get("sectionValue"))):
                first_subj_val = raw.get("subjectValue", "")
                first_sec_val = raw.get("sectionValue", "")
                remaining = subjects[idx + 1:]
                break
        t_seed = time.monotonic()

        state["stage"] = "parallel"
        fast, diag = {}, []
        if remaining and deadline - time.monotonic() >= PARALLEL_TIMEOUT:
            fast, diag = fetch_parallel(
                page, remaining, clean_section, username, first_subj_val, first_sec_val
            )
        t_parallel = time.monotonic()

        state["stage"] = "fallback"
        fast_count = 0
        for subject in remaining:
            raw = fast.get(subject)
            if raw is not None:
                fast_count += 1
            else:
                raw = read_subject(subject, clean_section)
            results[subject] = format_report(raw)
        # The parallel replay uses the regular section. Select the elective
        # separately so its group can differ even for students in Sections A/B.
        if resolved_term == "Term-III":
            state["stage"] = "elective"
            course = ELECTIVES[elective.code]
            raw = read_subject(course, elective.group, timeout=FIRST_SUBJECT_TIMEOUT)
            results[course] = format_report(raw)
        if all(item.get("timedOut") for item in results.values()):
            raise PortalTimeoutError("No attendance report completed with records")
        t_done = time.monotonic()

        diag_note = f", diag={';'.join(dict.fromkeys(diag))}" if diag else ""
        log(
            f"Fetch SUCCESS in {t_done - t0:.2f}s "
            f"(browser={t_browser - t0:.2f}s, "
            f"login={t_login - t_browser:.2f}s[get={t_login_get:.2f},post={t_login_post:.2f}], "
            f"nav={t_nav - t_login:.2f}s, seed={t_seed - t_nav:.2f}s, "
            f"parallel={t_parallel - t_seed:.2f}s, fallback={t_done - t_parallel:.2f}s, "
            f"fast={fast_count}/{len(remaining)}, term={resolved_term}{diag_note})"
        )
        return {
            "success": True,
            "results": results,
            "section": clean_section,
            "term": resolved_term,
            **({"elective": {"code": elective.code, "group": elective.group}}
               if resolved_term == "Term-III" else {}),
        }


# ============================================================
# FASTAPI ROUTES
# ============================================================
@app.api_route("/", methods=["GET", "HEAD"])
def health():
    return {"ok": True, "service": RELAY_SERVICE_NAME, "version": 3, "browser": pool.status()}


@app.post("/api/olt-fetch")
def olt_fetch(payload: FetchRequest, x_relay_secret: str = Header(default="")):
    expected = os.getenv("OLT_RELAY_SECRET", "")
    if expected and x_relay_secret != expected:
        raise HTTPException(status_code=401, detail="Unauthorized relay call")

    if payload.term == "Term-III" and (
        not payload.elective or payload.elective.code not in ELECTIVES or payload.elective.group not in ("A", "B")
    ):
        return JSONResponse(status_code=400, content={
            "code": "ELECTIVE_REQUIRED", "error": "Choose an elective and group for Term III."
        })
    username = payload.username.strip()

    state = {"stage": "init"}
    try:
        data = scrape_olt(username, payload.password, payload.section, payload.term, state, payload.elective)
        return JSONResponse(status_code=200, content=data)
    except BrowserBusy:
        return JSONResponse(
            status_code=429,
            headers={"Retry-After": "5"},
            content={"code": "SERVER_BUSY", "error": "Attendance service is busy. Please try again shortly."},
        )
    except Exception as err:
        log(f"Attendance request failed at stage={state['stage']} ({type(err).__name__})")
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
