import os
import sys
import time
from getpass import getpass
from pathlib import Path
from urllib.parse import urlsplit

from DrissionPage import ChromiumOptions, ChromiumPage
from DrissionPage.errors import ContextLostError
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

# ============================================================
# CONFIG
# ============================================================
BASE = "https://olt.iimtrichy.ac.in"
LOGIN_URL = f"{BASE}/default"
ATTENDANCE_URL = f"{BASE}/SubjectAttendance"

USERNAME = "2601030"
PROGRAM = "PGPM 2026-28"
TERM = "Term-II"
SECTION = "A"
OUTPUT = Path("attendance.xlsx")
TIMEOUT = 45

SUBJECTS = [
    "Business Ethics",
    "Corporate Finance",
    "Information Systems for Managers",
    "Macro Economics for Managers",
    "Macro Organizational Behaviour",
    "Marketing Management-II",
    "Operations Research for Managers",
    "The Entrepreneurial Manager",
]

SIGNED_IN = "css:#signOffForm, #studdetForm, #attendanceForm"
CHALLENGES = ("just a moment", "attention required", "security verification", "access denied")


# ============================================================
# BROWSER & LOGIN
# ============================================================
def launch_browser(show=False):
    opts = ChromiumOptions()
    opts.auto_port()
    opts.headless(not show)
    opts.no_imgs(True)
    opts.mute(True)
    opts.set_argument("--window-size", "1366,900")
    page = ChromiumPage(opts)

    if not show:
        ua = page.run_js("return navigator.userAgent;") or ""
        if "HeadlessChrome" in ua:
            page.run_cdp("Network.setUserAgentOverride", userAgent=ua.replace("HeadlessChrome", "Chrome"))
    return page


def wait_portal(page, wait=15):
    deadline = time.monotonic() + wait
    while True:
        if urlsplit(page.url).netloc != "olt.iimtrichy.ac.in":
            raise RuntimeError("Unexpected portal URL.")
        if not any(x in (page.title or "").lower() for x in CHALLENGES):
            return
        if time.monotonic() >= deadline:
            raise RuntimeError("Cloudflare verification blocked headless mode. Try --show.")
        time.sleep(0.2)


def login(page, password):
    page.get(LOGIN_URL)
    wait_portal(page)
    if page.ele(SIGNED_IN, timeout=0.5):
        return

    user = page.ele("#UserName", timeout=15)
    pwd = page.ele("#Password", timeout=10)
    btn = (
        page.ele('css:button[formaction*="handler=Login"], input[type="submit"][formaction*="handler=Login"]', timeout=2)
        or page.ele("xpath://button[normalize-space(.)='Login']", timeout=2)
        or page.ele('css:input[type="submit"][value="Login"]', timeout=2)
    )
    if not (user and pwd and btn):
        raise RuntimeError("Login form elements not found.")

    user.input(USERNAME, clear=True)
    pwd.input(password, clear=True)
    btn.click()

    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        try:
            if page.ele(SIGNED_IN, timeout=0.3):
                return
            wait_portal(page, wait=1)
        except ContextLostError:
            pass
        time.sleep(0.1)
    raise RuntimeError("Login unsuccessful or timed out.")


# ============================================================
# JS: DROPDOWN STEPPER + PARALLEL FETCH
# ============================================================
STEP_JS = r"""
const [program, term, subject, section, roll, prepOnly] = arguments;
const norm = v => String(v || '').replace(/\s+/g, ' ').trim();
const form = document.querySelector('#attendanceForm');
if (!form) return { wait: true };

const busy = window.Sys?.WebForms?.PageRequestManager?.getInstance()?.get_isInAsyncPostBack();
if (document.readyState !== 'complete' || busy || window.jQuery?.active) return { wait: true };

const field = n => form.querySelector(`select[name="Selector.${n}"]`);
const selected = f => norm(f?.selectedOptions?.[0]?.text);
const findOpt = (f, w) => [...(f?.options || [])].find(o => norm(o.text).toLowerCase() === norm(w).toLowerCase());
const grid = form.querySelector('table[id$="GridViewAttendanceMerged"]');

const steps = prepOnly
  ? [['Program', field('Program'), program], ['Term', field('Term'), term]]
  : [['Program', field('Program'), program], ['Term', field('Term'), term],
     ['Subject', field('Subject'), subject], ['Section', field('Section'), section]];

for (const [, f, wanted] of steps) {
  if (!f || f.disabled) return { wait: true };
  const opt = findOpt(f, wanted);
  if (!opt || opt.disabled) return { wait: true };
  if (selected(f).toLowerCase() === norm(wanted).toLowerCase()) continue;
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

const rows = [...grid.rows].map(r => [...r.cells].map(c => norm(c.innerText)));
const row = rows.find(r => r[0] === roll);
if (!row) return { wait: true };
const headers = rows.find(r => r.length === row.length && /roll/i.test(r[0]));
if (!headers || !/attended/i.test(headers[headers.length - 2]) || !/total/i.test(headers[headers.length - 1])) {
  return { wait: true };
}
return { headers, row, subject: selected(field('Subject')), section: selected(field('Section')) };
"""

PARALLEL_FETCH_JS = r"""
const [subjects, section, roll] = arguments;
window.__oltDone = false;
window.__oltOut = {};

(async () => {
  const norm = v => String(v || '').replace(/\s+/g, ' ').trim();
  const findOpt = (sel, w) => [...(sel?.options || [])].find(o => norm(o.text).toLowerCase() === norm(w).toLowerCase());

  const extract = (doc, wantedSubj) => {
    const form = doc.querySelector('#attendanceForm');
    const grid = form?.querySelector('table[id$="GridViewAttendanceMerged"]');
    if (!grid) return null;
    const subj = norm(form.querySelector('select[name="Selector.Subject"]')?.selectedOptions?.[0]?.text);
    const sec = norm(form.querySelector('select[name="Selector.Section"]')?.selectedOptions?.[0]?.text);
    if (subj.toLowerCase() !== norm(wantedSubj).toLowerCase() || sec.toLowerCase() !== norm(section).toLowerCase()) return null;
    const rows = [...grid.rows].map(r => [...r.cells].map(c => norm(c.textContent)));
    const row = rows.find(r => r[0] === roll);
    if (!row) return null;
    const headers = rows.find(r => r.length === row.length && /roll/i.test(r[0]));
    if (!headers || !/attended/i.test(headers[headers.length - 2]) || !/total/i.test(headers[headers.length - 1])) return null;
    return { headers, row, subject: subj, section: sec };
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
    for (const [k, v] of fd.entries()) if (typeof v === 'string') params.append(k, v);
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
  if (!baseForm || !subjSel) { window.__oltDone = true; return; }

  const fetchOne = async (wantedSubj) => {
    try {
      const opt = findOpt(subjSel, wantedSubj);
      if (!opt) return null;
      const doc1 = await postForm(baseForm, 'Selector.Subject', opt.value);
      if (!doc1) return null;
      const direct = extract(doc1, wantedSubj);
      if (direct) return direct;
      const form1 = doc1.querySelector('#attendanceForm');
      const secOpt = findOpt(form1?.querySelector('select[name="Selector.Section"]'), section);
      if (!form1 || !secOpt) return null;
      const doc2 = await postForm(form1, 'Selector.Section', secOpt.value);
      return doc2 ? extract(doc2, wantedSubj) : null;
    } catch { return null; }
  };

  const results = await Promise.all(subjects.map(async s => [s, await fetchOne(s)]));
  for (const [s, data] of results) if (data) window.__oltOut[s] = data;
  window.__oltDone = true;
})();
"""


def run_step(page, subject="", prep_only=False):
    deadline = time.monotonic() + TIMEOUT
    while time.monotonic() < deadline:
        try:
            res = page.run_js(STEP_JS, PROGRAM, TERM, subject, SECTION, USERNAME, prep_only)
        except ContextLostError:
            time.sleep(0.1)
            continue
        if isinstance(res, dict):
            if res.get("ready") or "row" in res:
                return res
            time.sleep(0.15 if res.get("changed") else 0.08)
        else:
            time.sleep(0.1)
    raise TimeoutError(f"Timed out waiting for {subject or 'Program/Term'}.")


def fetch_parallel(page):
    try:
        page.run_js(PARALLEL_FETCH_JS, SUBJECTS, SECTION, USERNAME)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if page.run_js("return window.__oltDone === true;"):
                return page.run_js("return window.__oltOut || {};") or {}
            time.sleep(0.05)
    except Exception:
        pass
    return {}


# ============================================================
# PARSE, PRINT & SAVE EXCEL (NO PANDAS)
# ============================================================
def parse_report(r):
    headers, row = r["headers"], r["row"]
    attended, total = int(row[-2]), int(row[-1])
    return {
        "Subject": r["subject"],
        "Attended": attended,
        "Total": total,
        "Missed": total - attended,
        "Pct": attended / total if total else None,
        "Sessions": [(r["subject"], h, m) for h, m in zip(headers[2:-2], row[2:-2])],
        "Headers": headers,
        "Row": row,
    }


def safe_cell(val):
    return f"'{val}" if isinstance(val, str) and val.startswith("=") else val


def save_excel(records):
    wb = Workbook()
    navy = PatternFill("solid", fgColor="17365D")
    green = PatternFill("solid", fgColor="C6EFCE")
    yellow = PatternFill("solid", fgColor="FFEB9C")
    red = PatternFill("solid", fgColor="FFC7CE")

    summary = wb.active
    summary.title = f"{TERM} Summary"
    summary.append(["Subject", "Attended", "Total Classes", "Not Attended", "Attendance %"])
    for r in records:
        summary.append([r["Subject"], r["Attended"], r["Total"], r["Missed"], r["Pct"]])

    tot_att = sum(r["Attended"] for r in records)
    tot_cls = sum(r["Total"] for r in records)
    summary.append(["OVERALL", tot_att, tot_cls, tot_cls - tot_att, tot_att / tot_cls if tot_cls else None])

    sessions = wb.create_sheet("Session Details")
    sessions.append(["Subject", "Session", "Status"])
    for r in records:
        for s in r["Sessions"]:
            sessions.append([safe_cell(x) for x in s])

    for idx, r in enumerate(records, 1):
        ws = wb.create_sheet(f"{idx}. {r['Subject']}"[:31])
        ws.append([safe_cell(x) for x in r["Headers"]])
        ws.append([safe_cell(x) for x in r["Row"]])

    for ws in wb.worksheets:
        ws.freeze_panes = "B2"
        ws.auto_filter.ref = ws.dimensions
        ws.sheet_view.showGridLines = False
        ws.row_dimensions[1].height = 26
        for c in ws[1]:
            c.font = Font(bold=True, color="FFFFFF")
            c.fill = navy
            c.alignment = Alignment(horizontal="center", vertical="center")
        for col in ws.columns:
            w = max(len(str(c.value or "")) for c in col)
            ws.column_dimensions[get_column_letter(col[0].column)].width = min(max(w + 4, 12), 45)
        for row in ws.iter_rows(min_row=2):
            for c in row:
                if c.value == "P":
                    c.fill = green
                elif c.value == "A":
                    c.fill = red

    for row in range(2, summary.max_row + 1):
        c = summary.cell(row, 5)
        c.number_format = "0.00%"
        if c.value is not None:
            c.fill = green if c.value >= 0.90 else (yellow if c.value >= 0.85 else red)
            c.font = Font(bold=True)

    for c in summary[summary.max_row]:
        c.font = Font(bold=True, color="FFFFFF")
        c.fill = navy

    wb.save(OUTPUT)
    print(f"\nExcel saved: {OUTPUT.resolve()}")


def print_summary(records):
    print("\n" + "=" * 84)
    print(f"{'Subject':42}{'Attended':11}{'Total':9}{'Missed':9}Percentage")
    print("=" * 84)
    for r in records:
        pct = f"{r['Pct']:.2%}" if r["Pct"] is not None else "N/A"
        print(f"{r['Subject']:<42}{r['Attended']:<11}{r['Total']:<9}{r['Missed']:<9}{pct}")
    print("=" * 84)
    att = sum(r["Attended"] for r in records)
    tot = sum(r["Total"] for r in records)
    if tot:
        print(f"{'OVERALL':<42}{att:<11}{tot:<9}{tot - att:<9}{att / tot:.2%}")
    print("=" * 84)


# ============================================================
# MAIN
# ============================================================
def main():
    password = os.getenv("OLT_PASS") or getpass("OLT password: ")
    if not password:
        sys.exit("Password cannot be empty.")

    start = time.monotonic()
    page = launch_browser(show="--show" in sys.argv)
    records, errors = [], []

    try:
        print("Logging in...", flush=True)
        login(page, password)
        del password

        page.get(ATTENDANCE_URL)
        wait_portal(page)
        run_step(page, prep_only=True)

        print("Fetching all subjects...", flush=True)
        fast = fetch_parallel(page)

        for subj in SUBJECTS:
            try:
                report = fast.get(subj) or run_step(page, subject=subj)
                rec = parse_report(report)
                records.append(rec)
                tag = "fast" if subj in fast else "dom"
                print(f"  [OK:{tag}] {rec['Subject']}: {rec['Attended']}/{rec['Total']}", flush=True)
            except Exception as e:
                errors.append((subj, str(e)))
                print(f"  [FAIL] {subj}: {e}", flush=True)
    finally:
        page.quit()

    if records:
        print_summary(records)
        save_excel(records)

    print(f"\nFetched: {len(records)}/{len(SUBJECTS)} | Errors: {len(errors)} | Time: {time.monotonic() - start:.2f}s")
    if errors:
        sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except PermissionError:
        sys.exit("Close attendance.xlsx in Excel and try again.")
    except KeyboardInterrupt:
        sys.exit("\nCancelled.")