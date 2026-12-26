from contextlib import asynccontextmanager
import json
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

# Cloudflare edge tokens contain zero student identity; keeping them prevents
# repeated 10-15s Cloudflare JS challenges on Render's 0.1 vCPU.
CF_COOKIE_NAMES = {"cf_clearance", "__cf_bm", "_cfuvid"}

CLOUDFLARE_WAIT = 15
FIRST_SUBJECT_TIMEOUT = 22
SUBJECT_TIMEOUT = 10
BROWSER_IDLE_TTL = 3600  # keep warm for 1 hour to avoid 15s cold launches

browser_lock = threading.Lock()
_warm_page = None
_last_used = 0.0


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
# WARM BROWSER POOL (SINGLE ISOLATED INSTANCE)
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

    return page


def close_browser():
    global _warm_page
    page = _warm_page
    _warm_page = None
    if page is not None:
        try:
            page.quit()
        except Exception:
            pass


def clear_olt_session(page, clear_all_cookies: bool = False):
    """Wipe all OLT auth cookies & browser storage while preserving Cloudflare clearance."""
    if clear_all_cookies:
        try:
            page.run_cdp("Network.clearBrowserCookies")
        except Exception:
            pass
    else:
        try:
            cookies = page.run_cdp("Network.getCookies", urls=[BASE_URL]).get("cookies", [])
            for c in cookies:
                name = c.get("name", "")
                if name and name not in CF_COOKIE_NAMES:
                    page.run_cdp(
                        "Network.deleteCookies",
                        name=name,
                        domain=c.get("domain", ""),
                        path=c.get("path", "/"),
                    )
        except Exception:
            try:
                page.run_cdp("Network.clearBrowserCookies")
            except Exception:
                pass

    try:
        page.run_cdp(
            "Storage.clearDataForOrigin",
            origin=BASE_URL,
            storageTypes="local_storage,session_storage,indexeddb,websql,cache_storage",
        )
    except Exception:
        pass


def get_warm_browser():
    global _warm_page, _last_used
    if _warm_page is not None:
        try:
            if _warm_page.run_js("return 1;", timeout=3) == 1:
                _last_used = time.monotonic()
                return _warm_page
        except Exception:
            close_browser()

    _warm_page = launch_browser()
    _last_used = time.monotonic()
    return _warm_page


def _warmup_worker():
    if browser_lock.acquire(blocking=False):
        try:
            t0 = time.monotonic()
            page = get_warm_browser()
            t_chrome = time.monotonic()
            try:
                page.get(LOGIN_URL, retry=1, timeout=20)
                wait_portal(page, wait=12)
                clear_olt_session(page)
            except Exception:
                pass
            log(
                f"Warm Chromium ready in {time.monotonic() - t0:.2f}s "
                f"(launch={t_chrome - t0:.2f}s, cf_warm={time.monotonic() - t_chrome:.2f}s)"
            )
        except Exception as err:
            log(f"Warm Chromium preload skipped ({type(err).__name__})")
        finally:
            browser_lock.release()


def _idle_reaper():
    while True:
        time.sleep(120)
        if _warm_page is None:
            continue
        if time.monotonic() - _last_used < BROWSER_IDLE_TTL:
            continue
        if browser_lock.acquire(blocking=False):
            try:
                if _warm_page is not None and time.monotonic() - _last_used >= BROWSER_IDLE_TTL:
                    close_browser()
                    log("Closed idle Chromium to free memory")
            finally:
                browser_lock.release()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    threading.Thread(target=_warmup_worker, daemon=True).start()
    threading.Thread(target=_idle_reaper, daemon=True).start()
    yield
    with browser_lock:
        close_browser()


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


def login(page, username: str, password: str) -> tuple[float, float]:
    t0 = time.monotonic()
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
            # Safety guard: never reuse an unexpected existing OLT session
            clear_olt_session(page, clear_all_cookies=True)
            page.get(LOGIN_URL, retry=1, timeout=20)
            wait_portal(page)
            continue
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
    const step = window.__oltStep || sessionStorage.getItem('__oltStep');
    if (step !== 'Subject' && step !== 'Section') return;
    try {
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

const steps = [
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
    if ((label === 'Subject' || label === 'Section') && validOpts.length > 0) {
      return { notStarted: true };
    }
    return { wait: true };
  }
  if (namesMatch(selected(f), wanted)) continue;
  if (recordTraffic) {
    installRecorder();
    window.__oltStep = label;
    try { sessionStorage.setItem('__oltStep', label); } catch {}
  }
  window.__oldGrid = grid ? [grid, grid.innerHTML] : null;
  window.__changedAt = Date.now();
  f.selectedIndex = opt.index;
  f.dispatchEvent(new Event('change', { bubbles: true }));
  return { changed: true };
}

const old = window.__oldGrid;
if (!grid || grid.rows.length < 2) {
  const body = (form.textContent || '').toLowerCase();
  if (/no\s+(records|data|attendance)|not\s+found/.test(body)) {
    return { notStarted: true };
  }
  if (window.__changedAt && Date.now() - window.__changedAt > 3500) {
    return { notStarted: true };
  }
  return { wait: true };
}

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
const subjField = field('Subject');
const secField = field('Section');
return {
  headers,
  headerParts,
  row,
  subject: selected(subjField),
  section: selected(secField),
  subjectValue: subjField?.value || '',
  sectionValue: secField?.value || '',
};
"""


# ============================================================
# JS: PROBE-FIRST PARALLEL REPLAY VIA CDP Runtime.evaluate
# ============================================================
PARALLEL_REPLAY_FN = r"""async ({ subjects, section, roll, firstSubjVal, firstSecVal }) => {
  const out = {};
  const diag = [];
  try {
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

    const cellParts = cell => {
      const clone = cell.cloneNode(true);
      clone.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
      return (clone.textContent || '').split(/\r?\n/).map(s => norm(s)).filter(Boolean);
    };

    const extractHtml = (text, wantedSubj) => {
      if (!text || !/GridViewAttendanceMerged/i.test(text)) return null;
      const doc = new DOMParser().parseFromString(text, 'text/html');
      const grid = doc.querySelector('table[id$="GridViewAttendanceMerged"]');
      if (!grid || grid.rows.length < 2) return null;

      const subjSel = doc.querySelector('select[name="Selector.Subject"]');
      const secSel = doc.querySelector('select[name="Selector.Section"]');
      const subj = subjSel ? selectedText(subjSel) : wantedSubj;
      const sec = secSel ? selectedText(secSel) : section;
      if (subjSel && subj && !namesMatch(subj, wantedSubj)) return null;
      if (secSel && sec && !namesMatch(sec, section)) return null;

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
      return { headers, headerParts, row, subject: subj || wantedSubj, section: sec || section };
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

      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 7000);
      try {
        const res = await fetch(url.href, {
          method,
          credentials: 'same-origin',
          signal: ac.signal,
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
      return { out, diag };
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
      return { out, diag };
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
        if (!opt) return { notStarted: true };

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
        diag.push(e?.name || 'err');
        return null;
      }
    };

    const [probeSubj, ...rest] = subjects;
    if (probeSubj) {
      const probeRes = await fetchOne(probeSubj);
      if (probeRes) {
        out[probeSubj] = probeRes;
        if (rest.length) {
          const queue = [...rest];
          const worker = async () => {
            while (queue.length) {
              const s = queue.shift();
              const data = await fetchOne(s);
              if (data) out[s] = data;
            }
          };
          await Promise.all(Array.from({ length: Math.min(4, rest.length) }, worker));
        }
      } else {
        diag.unshift([describeRec('sub', recSubj), describeRec('sec', recSec)].filter(Boolean).join('|'));
        diag.push('probe_miss');
      }
    }
  } catch (e) {
    diag.push(`js_${e?.name || 'err'}:${String(e?.message || '').slice(0, 60)}`);
  }
  return { out, diag };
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

    while time.monotonic() < deadline:
        try:
            res = page.run_js(
                STEP_JS, OLT_PROGRAM, term, subject, section, username, record_traffic,
                timeout=4,
            )
        except (ContextLostError, TimeoutError):
            time.sleep(0.06)
            continue

        if isinstance(res, dict):
            if res.get("error"):
                raise RuntimeError("Unexpected OLT destination")
            if res.get("challenge"):
                wait_portal(page, wait=CLOUDFLARE_WAIT)
                continue
            if res.get("notStarted") or "row" in res:
                return res
            time.sleep(0.08 if res.get("changed") else 0.04)
        else:
            time.sleep(0.05)

    return {"notStarted": True}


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
    try:
        payload = json.dumps({
            "subjects": subjects,
            "section": section,
            "roll": username,
            "firstSubjVal": first_subj_val,
            "firstSecVal": first_sec_val,
        })
        res = page.run_cdp(
            "Runtime.evaluate",
            expression=f"({PARALLEL_REPLAY_FN})({payload})",
            awaitPromise=True,
            returnByValue=True,
            _timeout=18,
        )
        if res.get("exceptionDetails"):
            desc = (
                res["exceptionDetails"].get("exception", {}).get("description")
                or res["exceptionDetails"].get("text")
                or "eval_err"
            )
            return {}, [f"cdp_js:{str(desc).splitlines()[0][:80]}"]
        val = res.get("result", {}).get("value")
        if isinstance(val, dict):
            return val.get("out") or {}, val.get("diag") or []
        return {}, ["bad_eval_val"]
    except Exception as err:
        return {}, [f"py_{type(err).__name__}:{str(err)[:60]}"]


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
def scrape_olt(username: str, password: str, section: str, term: str, state: dict) -> dict:
    resolved_term = term if term in TERMS else "Term-II"
    subjects = TERMS[resolved_term]
    clean_section = str(section or "A").strip().upper()

    t0 = time.monotonic()
    state["stage"] = "browser"
    page = get_warm_browser()
    clear_olt_session(page)
    t_browser = time.monotonic()

    try:
        state["stage"] = "login"
        t_login_get, t_login_post = login(page, username, password)
        del password
        t_login = time.monotonic()

        state["stage"] = "nav"
        page.get(ATTENDANCE_URL, retry=1, timeout=20)
        wait_portal(page)
        try:
            page.run_js("sessionStorage.removeItem('__oltRec'); sessionStorage.removeItem('__oltStep');", timeout=3)
        except Exception:
            pass
        t_nav = time.monotonic()

        state["stage"] = "seed"
        results = {}
        first_subj_val = ""
        first_sec_val = ""
        remaining = []

        for idx, subject in enumerate(subjects):
            raw = run_step(
                page,
                resolved_term,
                clean_section,
                username,
                subject=subject,
                record_traffic=True,
                timeout=FIRST_SUBJECT_TIMEOUT if idx == 0 else SUBJECT_TIMEOUT,
            )
            results[subject] = format_report(raw)
            if raw and "row" in raw:
                first_subj_val = raw.get("subjectValue", "")
                first_sec_val = raw.get("sectionValue", "")
                remaining = subjects[idx + 1:]
                break
        t_seed = time.monotonic()

        state["stage"] = "parallel"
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
                raw = run_step(
                    page, resolved_term, clean_section, username, subject=subject
                )
            results[subject] = format_report(raw)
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
        }
    except Exception:
        if not isinstance(sys.exc_info()[1], ValueError):
            close_browser()
        raise
    finally:
        if _warm_page is not None:
            clear_olt_session(_warm_page)


# ============================================================
# FASTAPI ROUTES
# ============================================================
@app.api_route("/", methods=["GET", "HEAD"])
def health():
    return {"ok": True, "service": RELAY_SERVICE_NAME, "version": 3}


@app.post("/api/olt-fetch")
def olt_fetch(payload: FetchRequest, x_relay_secret: str = Header(default="")):
    expected = os.getenv("OLT_RELAY_SECRET", "")
    if expected and x_relay_secret != expected:
        raise HTTPException(status_code=401, detail="Unauthorized relay call")

    username = payload.username.strip()

    if not browser_lock.acquire(timeout=20):
        return JSONResponse(
            status_code=429,
            content={
                "code": "SERVER_BUSY",
                "error": "Attendance service is busy. Please try again shortly.",
            },
        )

    state = {"stage": "init"}
    try:
        data = scrape_olt(username, payload.password, payload.section, payload.term, state)
        return JSONResponse(status_code=200, content=data)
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
    finally:
        browser_lock.release()

# import os
# import re
# import sys
# import threading
# import time
# from urllib.parse import urlsplit

# from DrissionPage import ChromiumOptions, ChromiumPage
# from DrissionPage.errors import ContextLostError
# from fastapi import FastAPI, Header, HTTPException
# from fastapi.responses import JSONResponse
# from pydantic import BaseModel

# # ============================================================
# # CONFIGURATION
# # ============================================================
# BASE_URL = "https://olt.iimtrichy.ac.in"
# LOGIN_URL = f"{BASE_URL}/default"
# ATTENDANCE_URL = f"{BASE_URL}/SubjectAttendance"
# OLT_PROGRAM = "PGPM 2026-28"

# TERMS = {
#     "Term-I": [
#         "Business Statistics",
#         "Financial Reporting and Analysis",
#         "Managerial Communication",
#         "Managerial Economics",
#         "Marketing Management -I",
#         "Micro Organizational Behaviour",
#     ],
#     "Term-II": [
#         "Business Ethics",
#         "Corporate Finance",
#         "Information Systems for Managers",
#         "Macro Economics for Managers",
#         "Macro Organizational Behaviour",
#         "Marketing Management-II",
#         "Operations Research for Managers",
#         "The Entrepreneurial Manager",
#     ],
# }

# SIGNED_IN = "css:#signOffForm, #studdetForm, #attendanceForm"
# CHALLENGES = (
#     "just a moment",
#     "attention required",
#     "security verification",
#     "access denied",
# )

# CLOUDFLARE_WAIT = 15
# PREP_TIMEOUT = 25
# SUBJECT_TIMEOUT = 15

# app = FastAPI()
# browser_lock = threading.Lock()


# class FetchRequest(BaseModel):
#     username: str
#     password: str
#     section: str = "A"
#     term: str = "Term-II"


# class CloudflareBlockError(RuntimeError):
#     """Raised when Cloudflare verification blocks headless retrieval."""


# class PortalTimeoutError(TimeoutError):
#     """Raised when OLT takes too long to respond."""


# def log(msg: str):
#     print(f"[OLT-Relay] {msg}", flush=True)


# # ============================================================
# # BROWSER & PORTAL HELPERS
# # ============================================================
# def launch_browser():
#     opts = ChromiumOptions()
#     opts.auto_port()
#     opts.headless(True)
#     opts.no_imgs(True)
#     opts.mute(True)
#     opts.set_argument("--window-size", "1366,900")

#     chrome_path = os.getenv("CHROME_PATH") or os.getenv("CHROMIUM_PATH")
#     if chrome_path:
#         opts.set_browser_path(chrome_path)

#     if sys.platform.startswith("linux"):
#         opts.set_argument("--no-sandbox")
#         opts.set_argument("--disable-dev-shm-usage")
#         opts.set_argument("--disable-gpu")

#     page = ChromiumPage(opts)

#     try:
#         ua = page.run_js("return navigator.userAgent;") or ""
#         if "HeadlessChrome" in ua:
#             page.run_cdp(
#                 "Network.setUserAgentOverride",
#                 userAgent=ua.replace("HeadlessChrome", "Chrome"),
#             )
#     except Exception:
#         pass

#     return page


# def wait_portal(page, wait: float = CLOUDFLARE_WAIT):
#     deadline = time.monotonic() + wait
#     expected_host = urlsplit(BASE_URL).netloc

#     while True:
#         address = urlsplit(page.url)
#         if address.scheme != "https" or address.netloc != expected_host:
#             raise RuntimeError("Unexpected OLT destination")

#         title = (page.title or "").lower()
#         if not any(x in title for x in CHALLENGES):
#             return

#         if time.monotonic() >= deadline:
#             raise CloudflareBlockError("CLOUDFLARE_BLOCK:Interactive verification required")

#         time.sleep(0.2)


# def is_invalid_creds_page(page) -> bool:
#     try:
#         return bool(page.run_js("""
#             if (document.readyState !== 'complete') return false;
#             const busy = window.Sys?.WebForms?.PageRequestManager?.getInstance()?.get_isInAsyncPostBack();
#             if (busy || window.jQuery?.active) return false;
#             const errEls = document.querySelectorAll(
#                 '.validation-summary-errors, .text-danger, .alert-danger, ' +
#                 '[role="alert"], .field-validation-error, #lblMsg, #lblError'
#             );
#             const errText = [...errEls].map(e => e.innerText || '').join(' ');
#             if (/invalid|incorrect|wrong|failed|mismatch/i.test(errText)) return true;
#             const body = document.body?.innerText || '';
#             return /invalid\\s+(user\\s*name|password|credentials|login)|incorrect\\s+(user\\s*name|password)|login\\s+failed/i.test(body);
#         """))
#     except Exception:
#         return False


# def login(page, username: str, password: str):
#     page.get(LOGIN_URL)
#     wait_portal(page)

#     if page.ele(SIGNED_IN, timeout=0.5):
#         return

#     user = page.ele("#UserName", timeout=15)
#     pwd = page.ele("#Password", timeout=10)
#     btn = (
#         page.ele(
#             'css:button[formaction*="handler=Login"], '
#             'input[type="submit"][formaction*="handler=Login"]',
#             timeout=2,
#         )
#         or page.ele("xpath://button[normalize-space(.)='Login']", timeout=2)
#         or page.ele('css:input[type="submit"][value="Login"]', timeout=2)
#     )

#     if not (user and pwd and btn):
#         wait_portal(page, wait=3)
#         raise RuntimeError("OLT login form elements not found")

#     valid_form = btn.run_js("""
#         const form = this.form;
#         if (!form) return false;
#         const target = new URL(
#             this.getAttribute('formaction') || form.action,
#             document.baseURI
#         );
#         const method = (
#             this.getAttribute('formmethod') || form.method
#         ).toLowerCase();
#         return (
#             target.origin === location.origin &&
#             target.pathname.toLowerCase() === '/default' &&
#             method === 'post'
#         );
#     """)
#     if not valid_form:
#         raise RuntimeError("Unexpected OLT login form destination")

#     user.input(username, clear=True)
#     pwd.input(password, clear=True)
#     btn.click()

#     time.sleep(0.25)
#     deadline = time.monotonic() + 25
#     while time.monotonic() < deadline:
#         try:
#             if page.ele(SIGNED_IN, timeout=0.3):
#                 return
#             wait_portal(page, wait=1)
#             if is_invalid_creds_page(page):
#                 raise ValueError("INVALID_CREDS")
#         except ContextLostError:
#             pass
#         time.sleep(0.15)

#     if is_invalid_creds_page(page):
#         raise ValueError("INVALID_CREDS")
#     raise PortalTimeoutError("OLT login timed out")


# # ============================================================
# # JS: DROPDOWN STEPPER & PARALLEL IN-BROWSER FETCH
# # ============================================================
# STEP_JS = r"""
# const [program, term, subject, section, roll, prepOnly] = arguments;

# if (location.protocol !== 'https:' || location.hostname !== 'olt.iimtrichy.ac.in') {
#   return { error: 'UNEXPECTED_URL' };
# }

# const title = (document.title || '').toLowerCase();
# if (['just a moment', 'attention required', 'security verification', 'access denied']
#     .some(x => title.includes(x))) {
#   return { challenge: true };
# }

# const norm = v => String(v || '').replace(/\s+/g, ' ').trim();
# const clean = v => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
# const loose = v => clean(v).replace(/s/g, '');
# const namesMatch = (a, b) => {
#   const ca = clean(a), cb = clean(b);
#   if (!ca || !cb) return false;
#   if (ca === cb) return true;
#   const la = loose(a), lb = loose(b);
#   return la === lb || (la && lb && (la.includes(lb) || lb.includes(la)));
# };

# const findOpt = (sel, wanted) => {
#   const opts = [...(sel?.options || [])].filter(o => o.value !== '' && !o.disabled);
#   const wLower = norm(wanted).toLowerCase();
#   return (
#     opts.find(o => norm(o.text).toLowerCase() === wLower) ||
#     opts.find(o => clean(o.text) === clean(wanted) || clean(o.value) === clean(wanted)) ||
#     opts.find(o => loose(o.text) === loose(wanted) || loose(o.value) === loose(wanted)) ||
#     opts.find(o => namesMatch(o.text, wanted))
#   );
# };

# const cellParts = cell => {
#   const clone = cell.cloneNode(true);
#   clone.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
#   return (clone.textContent || '')
#     .split(/\r?\n/)
#     .map(s => norm(s))
#     .filter(Boolean);
# };

# const form = document.querySelector('#attendanceForm');
# if (!form) return { wait: true };

# const busy = window.Sys?.WebForms?.PageRequestManager?.getInstance()?.get_isInAsyncPostBack();
# if (document.readyState !== 'complete' || busy || window.jQuery?.active) return { wait: true };

# const field = n => form.querySelector(`select[name="Selector.${n}"]`);
# const selected = f => norm(f?.selectedOptions?.[0]?.text);
# const grid = form.querySelector('table[id$="GridViewAttendanceMerged"]');

# const steps = prepOnly
#   ? [['Program', field('Program'), program], ['Term', field('Term'), term]]
#   : [
#       ['Program', field('Program'), program],
#       ['Term', field('Term'), term],
#       ['Subject', field('Subject'), subject],
#       ['Section', field('Section'), section],
#     ];

# for (const [label, f, wanted] of steps) {
#   if (!f || f.disabled) return { wait: true };
#   const opt = findOpt(f, wanted);
#   if (!opt) {
#     const validOpts = [...f.options].filter(o => o.value !== '');
#     if (!prepOnly && (label === 'Subject' || label === 'Section') && validOpts.length > 0) {
#       return { notStarted: true };
#     }
#     return { wait: true };
#   }
#   if (namesMatch(selected(f), wanted)) continue;
#   window.__oldGrid = grid ? [grid, grid.innerHTML] : null;
#   f.selectedIndex = opt.index;
#   f.dispatchEvent(new Event('change', { bubbles: true }));
#   return { changed: true };
# }

# if (prepOnly) {
#   const sf = field('Subject');
#   return sf && !sf.disabled && sf.options.length > 1 ? { ready: true } : { wait: true };
# }

# const old = window.__oldGrid;
# if (!grid || !grid.getClientRects().length) return { wait: true };
# if (old && old[0] === grid && old[1] === grid.innerHTML) return { wait: true };

# const rawRows = [...grid.rows];
# const rows = rawRows.map(r => [...r.cells].map(c => norm(c.textContent)));
# const rowIdx = rows.findIndex(r => r[0] === roll);
# if (rowIdx === -1) return { wait: true };
# const row = rows[rowIdx];

# const hdrIdx = rows.findIndex(r => r.length === row.length && /roll/i.test(r[0]));
# if (hdrIdx === -1) return { wait: true };
# const headers = rows[hdrIdx];
# if (!/attended/i.test(headers[headers.length - 2]) || !/total/i.test(headers[headers.length - 1])) {
#   return { wait: true };
# }

# const headerParts = [...rawRows[hdrIdx].cells].map(cellParts);
# return {
#   headers,
#   headerParts,
#   row,
#   subject: selected(field('Subject')),
#   section: selected(field('Section')),
# };
# """

# PARALLEL_FETCH_JS = r"""
# const [subjects, section, roll] = arguments;
# window.__oltDone = false;
# window.__oltOut = {};

# (async () => {
#   const norm = v => String(v || '').replace(/\s+/g, ' ').trim();
#   const clean = v => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
#   const loose = v => clean(v).replace(/s/g, '');
#   const namesMatch = (a, b) => {
#     const ca = clean(a), cb = clean(b);
#     if (!ca || !cb) return false;
#     if (ca === cb) return true;
#     const la = loose(a), lb = loose(b);
#     return la === lb || (la && lb && (la.includes(lb) || lb.includes(la)));
#   };

#   const findOpt = (sel, wanted) => {
#     const opts = [...(sel?.options || [])].filter(o => o.value !== '' && !o.disabled);
#     const wLower = norm(wanted).toLowerCase();
#     return (
#       opts.find(o => norm(o.text).toLowerCase() === wLower) ||
#       opts.find(o => clean(o.text) === clean(wanted) || clean(o.value) === clean(wanted)) ||
#       opts.find(o => loose(o.text) === loose(wanted) || loose(o.value) === loose(wanted)) ||
#       opts.find(o => namesMatch(o.text, wanted))
#     );
#   };

#   const cellParts = cell => {
#     const clone = cell.cloneNode(true);
#     clone.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
#     return (clone.textContent || '')
#       .split(/\r?\n/)
#       .map(s => norm(s))
#       .filter(Boolean);
#   };

#   const extract = (doc, wantedSubj) => {
#     const form = doc.querySelector('#attendanceForm');
#     const grid = form?.querySelector('table[id$="GridViewAttendanceMerged"]');
#     if (!grid) return null;

#     const subj = norm(form.querySelector('select[name="Selector.Subject"]')?.selectedOptions?.[0]?.text);
#     const sec = norm(form.querySelector('select[name="Selector.Section"]')?.selectedOptions?.[0]?.text);
#     if (!namesMatch(subj, wantedSubj) || !namesMatch(sec, section)) return null;

#     const rawRows = [...grid.rows];
#     const rows = rawRows.map(r => [...r.cells].map(c => norm(c.textContent)));
#     const rowIdx = rows.findIndex(r => r[0] === roll);
#     if (rowIdx === -1) return null;
#     const row = rows[rowIdx];

#     const hdrIdx = rows.findIndex(r => r.length === row.length && /roll/i.test(r[0]));
#     if (hdrIdx === -1) return null;
#     const headers = rows[hdrIdx];
#     if (!/attended/i.test(headers[headers.length - 2]) || !/total/i.test(headers[headers.length - 1])) {
#       return null;
#     }

#     const headerParts = [...rawRows[hdrIdx].cells].map(cellParts);
#     return { headers, headerParts, row, subject: subj, section: sec };
#   };

#   const postForm = async (formEl, fieldName, value) => {
#     const fd = new FormData(formEl);
#     fd.set(fieldName, value);
#     if (fd.has('__EVENTTARGET')) {
#       fd.set('__EVENTTARGET', fieldName);
#       fd.set('__EVENTARGUMENT', '');
#     }
#     const action = formEl.getAttribute('action') || location.href;
#     const method = (formEl.getAttribute('method') || 'post').toLowerCase();
#     const params = new URLSearchParams();
#     for (const [k, v] of fd.entries()) {
#       if (typeof v === 'string') params.append(k, v);
#     }
#     const isGet = method === 'get';
#     const res = await fetch(isGet ? action.split('?')[0] + '?' + params : action, {
#       method: method.toUpperCase(),
#       credentials: 'same-origin',
#       headers: isGet ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' },
#       body: isGet ? undefined : params.toString(),
#     });
#     return res.ok ? new DOMParser().parseFromString(await res.text(), 'text/html') : null;
#   };

#   const baseForm = document.querySelector('#attendanceForm');
#   const subjSel = baseForm?.querySelector('select[name="Selector.Subject"]');
#   if (!baseForm || !subjSel) {
#     window.__oltDone = true;
#     return;
#   }

#   const fetchOne = async (wantedSubj) => {
#     try {
#       const opt = findOpt(subjSel, wantedSubj);
#       if (!opt) return { notStarted: true };

#       const doc1 = await postForm(baseForm, 'Selector.Subject', opt.value);
#       if (!doc1) return null;

#       const direct = extract(doc1, wantedSubj);
#       if (direct) return direct;

#       const form1 = doc1.querySelector('#attendanceForm');
#       const secSel = form1?.querySelector('select[name="Selector.Section"]');
#       const secOpt = findOpt(secSel, section);
#       if (!form1 || !secOpt) return null;

#       const doc2 = await postForm(form1, 'Selector.Section', secOpt.value);
#       return doc2 ? extract(doc2, wantedSubj) : null;
#     } catch {
#       return null;
#     }
#   };

#   const results = await Promise.all(subjects.map(async s => [s, await fetchOne(s)]));
#   for (const [s, data] of results) {
#     if (data) window.__oltOut[s] = data;
#   }
#   window.__oltDone = true;
# })();
# """


# def run_step(page, term: str, section: str, username: str, subject: str = "", prep_only: bool = False):
#     timeout = PREP_TIMEOUT if prep_only else SUBJECT_TIMEOUT
#     deadline = time.monotonic() + timeout

#     while time.monotonic() < deadline:
#         try:
#             res = page.run_js(
#                 STEP_JS, OLT_PROGRAM, term, subject, section, username, prep_only
#             )
#         except ContextLostError:
#             time.sleep(0.1)
#             continue

#         if isinstance(res, dict):
#             if res.get("error"):
#                 raise RuntimeError("Unexpected OLT destination")
#             if res.get("challenge"):
#                 wait_portal(page, wait=CLOUDFLARE_WAIT)
#                 continue
#             if res.get("notStarted") or res.get("ready") or "row" in res:
#                 return res
#             time.sleep(0.15 if res.get("changed") else 0.08)
#         else:
#             time.sleep(0.1)

#     if prep_only:
#         raise PortalTimeoutError("Timed out loading Program/Term dropdowns")
#     return {"notStarted": True}


# def fetch_parallel(page, subjects: list, section: str, username: str) -> dict:
#     try:
#         page.run_js(PARALLEL_FETCH_JS, subjects, section, username)
#         deadline = time.monotonic() + 20
#         while time.monotonic() < deadline:
#             if page.run_js("return window.__oltDone === true;"):
#                 return page.run_js("return window.__oltOut || {};") or {}
#             time.sleep(0.05)
#     except Exception:
#         pass
#     return {}


# # ============================================================
# # FORMAT ATTENDANCE RESPONSE (EXACT OLD API SCHEMA)
# # ============================================================
# def not_started_result() -> dict:
#     return {
#         "classes": [],
#         "attended": 0,
#         "total": 0,
#         "percentage": None,
#         "notStarted": True,
#     }


# def parse_integer(value) -> int:
#     m = re.match(r"^\s*[+-]?\d+", str(value or ""))
#     return int(m.group()) if m else 0


# def parse_class_header(parts: list) -> dict:
#     if len(parts) >= 3:
#         return {"class": parts[0], "date": parts[1], "time": parts[2]}
#     full_text = " ".join(parts).strip()
#     m = re.search(r"(\d+)\s+(\d{2}-\d{2}-\d{2})\s+(\d{2}:\d{2})", full_text)
#     if m:
#         return {"class": m.group(1), "date": m.group(2), "time": m.group(3)}
#     return {"class": full_text, "date": "", "time": ""}


# def format_report(report: dict) -> dict:
#     if not report or report.get("notStarted") or "row" not in report:
#         return not_started_result()

#     headers = report["headers"]
#     header_parts = report.get("headerParts") or [[h] for h in headers]
#     row = report["row"]

#     if len(row) < 4 or len(headers) != len(row):
#         return not_started_result()

#     class_headers = header_parts[2:-2]
#     if not class_headers:
#         return not_started_result()

#     attendance_values = []
#     for parts, status in zip(class_headers, row[2:-2]):
#         info = parse_class_header(parts)
#         attendance_values.append({**info, "status": str(status or "").strip()})

#     attended = parse_integer(row[-2])
#     total = parse_integer(row[-1])
#     percentage = f"{(attended / total) * 100:.2f}" if total else None

#     return {
#         "classes": attendance_values,
#         "attended": attended,
#         "total": total,
#         "percentage": percentage,
#     }


# # ============================================================
# # CORE SCRAPER
# # ============================================================
# def scrape_olt(username: str, password: str, section: str, term: str) -> dict:
#     resolved_term = term if term in TERMS else "Term-II"
#     subjects = TERMS[resolved_term]
#     clean_section = str(section or "A").strip().upper()
#     t0 = time.monotonic()

#     page = launch_browser()
#     try:
#         login(page, username, password)
#         del password

#         page.get(ATTENDANCE_URL)
#         wait_portal(page)

#         run_step(page, resolved_term, clean_section, username, prep_only=True)
#         fast = fetch_parallel(page, subjects, clean_section, username)

#         results = {}
#         fast_count = 0
#         for subject in subjects:
#             raw = fast.get(subject)
#             if raw is not None:
#                 fast_count += 1
#             else:
#                 raw = run_step(page, resolved_term, clean_section, username, subject=subject)
#             results[subject] = format_report(raw)

#         log(
#             f"Fetch SUCCESS in {time.monotonic() - t0:.2f}s "
#             f"(fast={fast_count}/{len(subjects)}, term={resolved_term})"
#         )
#         return {
#             "success": True,
#             "results": results,
#             "section": clean_section,
#             "term": resolved_term,
#         }
#     finally:
#         try:
#             page.quit()
#         except Exception:
#             pass


# # ============================================================
# # FASTAPI ROUTES
# # ============================================================
# @app.api_route("/", methods=["GET", "HEAD"])
# def health():
#     return {"ok": True, "service": "olt-camoufox-relay", "version": 3}


# @app.post("/api/olt-fetch")
# def olt_fetch(payload: FetchRequest, x_relay_secret: str = Header(default="")):
#     expected = os.getenv("OLT_RELAY_SECRET", "")
#     if expected and x_relay_secret != expected:
#         raise HTTPException(status_code=401, detail="Unauthorized relay call")

#     username = payload.username.strip()

#     if not browser_lock.acquire(timeout=5):
#         return JSONResponse(
#             status_code=429,
#             content={
#                 "code": "SERVER_BUSY",
#                 "error": "Attendance service is busy. Please try again shortly.",
#             },
#         )

#     try:
#         data = scrape_olt(username, payload.password, payload.section, payload.term)
#         return JSONResponse(status_code=200, content=data)
#     except Exception as err:
#         log(f"Attendance request failed ({type(err).__name__})")
#         if isinstance(err, ValueError) and str(err) == "INVALID_CREDS":
#             return JSONResponse(
#                 status_code=400,
#                 content={"code": "INVALID_CREDS", "error": "Invalid OLT Credentials"},
#             )

#         code = "RELAY_ERROR"
#         message = "OLT could not load the attendance form. Try opening attendance in OLT."
#         if isinstance(err, CloudflareBlockError) or str(err).startswith("CLOUDFLARE_BLOCK:"):
#             code = "CLOUDFLARE_BLOCK"
#             message = "OLT requires interactive verification. Open the OLT portal to view attendance."
#         elif isinstance(err, (PortalTimeoutError, TimeoutError)):
#             code = "OLT_TIMEOUT"
#             message = "OLT took too long to load. Please try again later or open OLT directly."

#         return JSONResponse(status_code=502, content={"code": code, "error": message})
#     finally:
#         browser_lock.release()