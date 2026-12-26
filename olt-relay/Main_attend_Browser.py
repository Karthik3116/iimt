import os
import sys
import time

from getpass import getpass
from pathlib import Path
from urllib.parse import urlsplit

import pandas as pd

from DrissionPage import ChromiumOptions, ChromiumPage
from DrissionPage.errors import ContextLostError

from openpyxl.styles import Font, PatternFill, Alignment
from openpyxl.utils import get_column_letter


# ============================================================
# CONFIGURATION
# ============================================================

BASE = "https://olt.iimtrichy.ac.in"
LOGIN_URL = BASE + "/default"
ATTENDANCE_URL = BASE + "/SubjectAttendance"

USERNAME = "2601030"
PROGRAM = "PGPM 2026-28"
TERM = "Term-II"
SECTION = "A"

OUTPUT = Path("attendance.xlsx")
PROFILE_DIR = Path(__file__).resolve().parent / ".olt_profile"
TIMEOUT = 60
CLOUDFLARE_WAIT = 15

# True = no browser window (default)
# Run with --show to watch the browser when troubleshooting
HEADLESS = True

SIGNED_IN = "css:#signOffForm, #studdetForm, #attendanceForm"

CHALLENGE_TITLES = [
    "just a moment",
    "attention required",
    "security verification",
    "access denied",
]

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


class CloudflareChallengeError(RuntimeError):
    """Raised when Cloudflare verification does not clear automatically."""


def log(message):
    print(message, flush=True)


# ============================================================
# BROWSER SETUP
# ============================================================

def build_options(mode):
    options = ChromiumOptions()
    options.auto_port()
    options.set_argument("--window-size", "1366,900")

    if mode == "headless":
        options.headless(True)
    elif mode == "hidden_window":
        options.headless(False)
        options.set_argument("--window-position", "-32000,-32000")
    else:  # visible
        options.headless(False)

    return options

def launch_browser(mode):
    options = build_options(mode)
    page = ChromiumPage(options)

    if mode == "headless":
        try:
            ua = page.run_js("return navigator.userAgent;") or ""
            if "HeadlessChrome" in ua:
                clean_ua = ua.replace("HeadlessChrome", "Chrome")
                page.run_cdp("Network.setUserAgentOverride", userAgent=clean_ua)
        except Exception:
            pass

    return page


# ============================================================
# CHECK PORTAL STATUS
# ============================================================

def is_challenge_page(page):
    title = (page.title or "").lower()
    return any(x in title for x in CHALLENGE_TITLES)


def check_portal(page, wait_seconds=0):
    deadline = time.monotonic() + wait_seconds

    while True:
        address = urlsplit(page.url)

        if address.scheme != "https" or address.netloc != "olt.iimtrichy.ac.in":
            raise RuntimeError("Unexpected portal destination.")

        if not is_challenge_page(page):
            return

        if time.monotonic() >= deadline:
            raise CloudflareChallengeError(
                "Cloudflare verification required. "
                "Automatic retrieval stopped. Try running with --show."
            )

        time.sleep(0.5)


# ============================================================
# LOGIN
# ============================================================

def login(page, password):
    log("Opening OLT login page...")
    page.get(LOGIN_URL)
    check_portal(page, wait_seconds=CLOUDFLARE_WAIT)
    log(f"Page title: {page.title}")

    if page.ele(SIGNED_IN, timeout=1):
        log("Already logged in.")
        return

    user = page.ele("#UserName", timeout=15)
    password_field = page.ele("#Password", timeout=10)

    if not user or not password_field:
        check_portal(page, wait_seconds=5)
        raise RuntimeError("Cannot find username or password field.")

    login_button = page.ele(
        'css:button[formaction*="handler=Login"], '
        'input[type="submit"][formaction*="handler=Login"]',
        timeout=3
    )

    if not login_button:
        login_button = page.ele(
            "xpath://button[normalize-space(.)='Login']", timeout=5
        )

    if not login_button:
        login_button = page.ele(
            'css:input[type="submit"][value="Login"]', timeout=3
        )

    if not login_button:
        raise RuntimeError("Login button not found.")

    check_portal(page, wait_seconds=5)

    valid_form = login_button.run_js("""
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
        raise RuntimeError("Unexpected login form destination.")

    user.input(USERNAME, clear=True)
    password_field.input(password, clear=True)

    log("Submitting login...")
    login_button.click()

    deadline = time.monotonic() + 30

    while time.monotonic() < deadline:
        try:
            check_portal(page, wait_seconds=3)

            if page.ele(SIGNED_IN, timeout=1):
                log("Login successful.")
                return

        except ContextLostError:
            pass

        time.sleep(0.5)

    raise RuntimeError(
        "Login unsuccessful or verification incomplete. No automatic retry."
    )


# ============================================================
# ATTENDANCE DROPDOWN AND TABLE LOGIC
# ============================================================

STEP = r"""
const [program, term, subject, section, roll] = arguments;

const norm = value =>
    String(value || '').replace(/\s+/g, ' ').trim();

const form = document.querySelector('#attendanceForm');

if (!form) {
    return { status: 'Waiting for attendance form' };
}

const busy = window.Sys?.WebForms
    ?.PageRequestManager
    ?.getInstance()
    ?.get_isInAsyncPostBack();

if (document.readyState !== 'complete' || busy || window.jQuery?.active) {
    return { status: 'Waiting for page refresh' };
}

const field = name =>
    form.querySelector('select[name="Selector.' + name + '"]');

const programField = field('Program');
const termField = field('Term');
const subjectField = field('Subject');
const sectionField = field('Section');

const selected = f => norm(f?.selectedOptions?.[0]?.text);

const findOption = (f, wanted) =>
    [...f.options].find(
        o => norm(o.text).toLowerCase() === norm(wanted).toLowerCase()
    );

const grid = form.querySelector('table[id$="GridViewAttendanceMerged"]');

const selections = [
    ['Program', programField, program],
    ['Term', termField, term],
    ['Subject', subjectField, subject],
    ['Section', sectionField, section]
];

for (const [label, f, wanted] of selections) {

    if (!f || f.disabled) {
        return { status: 'Waiting for ' + label + ' dropdown' };
    }

    const option = findOption(f, wanted);

    if (!option || option.disabled) {
        const available = [...f.options]
            .map(o => norm(o.text))
            .filter(Boolean)
            .join(', ');

        return {
            status: 'Waiting for ' + wanted + ' | Available: ' + available
        };
    }

    if (selected(f).toLowerCase() === norm(wanted).toLowerCase()) {
        continue;
    }

    window.__oldAttendance = grid ? [grid, grid.innerHTML] : null;

    f.selectedIndex = option.index;
    f.dispatchEvent(new Event('change', { bubbles: true }));

    return { status: label + ' -> ' + wanted, changed: true };
}

const old = window.__oldAttendance;

if (!grid || !grid.getClientRects().length) {
    return { status: 'Waiting for attendance table' };
}

if (old && old[0] === grid && old[1] === grid.innerHTML) {
    return { status: 'Waiting for refreshed attendance table' };
}

const rows = [...grid.rows].map(
    row => [...row.cells].map(cell => norm(cell.innerText))
);

const studentRow = rows.find(row => row[0] === roll);

if (!studentRow) {
    return { status: 'Waiting for your attendance row' };
}

const headers = rows.find(
    row => row.length === studentRow.length && /roll/i.test(row[0])
);

if (!headers) {
    return { status: 'Waiting for matching table headers' };
}

if (
    !/attended/i.test(headers[headers.length - 2]) ||
    !/total/i.test(headers[headers.length - 1])
) {
    return { status: 'Unexpected attendance table format' };
}

return {
    status: 'Report ready',
    headers: headers,
    row: studentRow,
    subject: selected(subjectField),
    section: selected(sectionField)
};
"""


# ============================================================
# FETCH INDIVIDUAL SUBJECT
# ============================================================

def get_report(page, subject, timeout=TIMEOUT):
    deadline = time.monotonic() + timeout
    previous = None
    last_status = ""

    while time.monotonic() < deadline:
        try:
            check_portal(page, wait_seconds=3)
            result = page.run_js(
                STEP, PROGRAM, TERM, subject, SECTION, USERNAME
            )
        except ContextLostError:
            previous = None
            time.sleep(0.5)
            continue

        if not isinstance(result, dict):
            previous = None
            time.sleep(0.5)
            continue

        status = result.get("status", "Waiting")

        if status != last_status:
            log("  " + status)
            last_status = status

        if "row" in result:
            if result == previous:
                return result
            previous = result
        else:
            previous = None

        if result.get("changed"):
            time.sleep(1.2)
        elif previous:
            time.sleep(0.8)
        else:
            time.sleep(0.3)

    raise TimeoutError(
        f"{subject}: attendance unavailable after "
        f"{timeout} seconds. Last step: {last_status}"
    )


# ============================================================
# PARSE ATTENDANCE
# ============================================================

def parse_report(report):
    headers = report["headers"]
    row = report["row"]

    if len(headers) != len(row):
        raise ValueError("Headers and row lengths do not match.")

    if len(row) < 4:
        raise ValueError("Incomplete attendance table.")

    if str(row[0]).strip() != USERNAME:
        raise ValueError("Unexpected student roll number.")

    if report["section"].strip().upper() != SECTION:
        raise ValueError("Unexpected section.")

    attended = int(row[-2])
    total = int(row[-1])

    if attended < 0 or total < attended:
        raise ValueError("Invalid attendance totals.")

    sessions = [
        {"Subject": report["subject"], "Session": header, "Status": mark}
        for header, mark in zip(headers[2:-2], row[2:-2])
    ]

    return {
        "Subject": report["subject"],
        "Roll Number": row[0],
        "Name": row[1],
        "Attended": attended,
        "Total Classes": total,
        "Not Attended": total - attended,
        "Attendance %": attended / total if total > 0 else None,
        "Sessions": sessions,
        "Headers": headers,
        "Row": row,
    }


# ============================================================
# EXCEL FORMATTING
# ============================================================

def solid(color):
    return PatternFill("solid", fgColor=color)


def format_sheet(sheet):
    sheet.freeze_panes = "B2"
    sheet.auto_filter.ref = sheet.dimensions
    sheet.sheet_view.showGridLines = False
    sheet.row_dimensions[1].height = 28

    for cell in sheet[1]:
        cell.font = Font(bold=True, color="FFFFFF")
        cell.fill = solid("17365D")
        cell.alignment = Alignment(horizontal="center", vertical="center")

    for column in sheet.columns:
        width = max(len(str(cell.value or "")) for cell in column)
        letter = get_column_letter(column[0].column)
        sheet.column_dimensions[letter].width = min(max(width + 4, 12), 50)

    for row in sheet.iter_rows(min_row=2):
        for cell in row:
            # Treat portal-supplied content as plain text.
            if cell.data_type == "f":
                cell.data_type = "s"

            if cell.value == "P":
                cell.fill = solid("C6EFCE")
            elif cell.value == "A":
                cell.fill = solid("FFC7CE")


# ============================================================
# SAVE EXCEL
# ============================================================

def save_excel(results, errors):
    keys = [
        "Subject", "Attended", "Total Classes",
        "Not Attended", "Attendance %"
    ]
    summary_rows = [{k: r[k] for k in keys} for r in results]
    session_rows = [s for r in results for s in r["Sessions"]]

    if not summary_rows:
        raise RuntimeError("No attendance records available to save.")

    attended = sum(r["Attended"] for r in summary_rows)
    total = sum(r["Total Classes"] for r in summary_rows)

    summary_rows.append({
        "Subject": (
            "OVERALL" if not errors else "OVERALL - AVAILABLE SUBJECTS"
        ),
        "Attended": attended,
        "Total Classes": total,
        "Not Attended": total - attended,
        "Attendance %": attended / total if total else None,
    })

    destination = OUTPUT if not errors else Path("attendance_partial.xlsx")

    with pd.ExcelWriter(destination, engine="openpyxl") as writer:
        pd.DataFrame(summary_rows).to_excel(
            writer, sheet_name="Term-II Summary", index=False
        )

        pd.DataFrame(
            session_rows, columns=["Subject", "Session", "Status"]
        ).to_excel(writer, sheet_name="Session Details", index=False)

        for index, record in enumerate(results, start=1):
            pd.DataFrame(
                [record["Row"]], columns=record["Headers"]
            ).to_excel(
                writer,
                sheet_name=f"{index}. {record['Subject']}"[:31],
                index=False
            )

        if errors:
            pd.DataFrame(errors).to_excel(
                writer, sheet_name="Errors", index=False
            )

        for sheet in writer.book.worksheets:
            format_sheet(sheet)

        summary = writer.book["Term-II Summary"]
        summary.column_dimensions["A"].width = 45

        for row in range(2, summary.max_row + 1):
            cell = summary.cell(row, 5)
            cell.number_format = "0.00%"

            if cell.value is not None:
                if cell.value >= 0.90:
                    color = "C6EFCE"
                elif cell.value >= 0.85:
                    color = "FFEB9C"
                else:
                    color = "FFC7CE"

                cell.fill = solid(color)
                cell.font = Font(bold=True)

        for cell in summary[summary.max_row]:
            cell.font = Font(bold=True, color="FFFFFF")
            cell.fill = solid("17365D")

        summary.row_dimensions[summary.max_row].height = 24

    log(f"\nExcel saved: {destination.resolve()}")


# ============================================================
# PRINT FINAL SUMMARY
# ============================================================

def print_line(name, attended, total, percentage):
    text = f"{percentage:.2%}" if percentage is not None else "N/A"
    print(
        f"{name:<42}{attended:<12}{total:<10}{total - attended:<10}{text}"
    )


def print_summary(results):
    print("\n" + "=" * 86)
    print(
        f"{'Subject':42}{'Attended':12}{'Total':10}"
        f"{'Missed':10}Percentage"
    )
    print("=" * 86)

    for r in results:
        print_line(
            r["Subject"], r["Attended"],
            r["Total Classes"], r["Attendance %"]
        )

    print("=" * 86)

    attended = sum(r["Attended"] for r in results)
    total = sum(r["Total Classes"] for r in results)

    if total:
        print_line(
            "OVERALL (FETCHED SUBJECTS)",
            attended, total, attended / total
        )

    print("=" * 86)


# ============================================================
# MAIN
# ============================================================

def main():
    password = os.getenv("OLT_PASS") or getpass("OLT password: ")

    if not password:
        log("Password cannot be empty.")
        sys.exit(1)

    start = time.monotonic()
    results = []
    errors = []

    show_browser = "--show" in sys.argv or not HEADLESS
    modes_to_try = ["visible"] if show_browser else ["headless", "hidden_window"]

    page = None

    try:
        for idx, mode in enumerate(modes_to_try):
            log(f"Browser mode: {mode}")
            page = launch_browser(mode)

            try:
                login(page, password)
                break
            except CloudflareChallengeError:
                if idx < len(modes_to_try) - 1:
                    log(
                        "Cloudflare blocked pure headless mode. "
                        "Retrying in hidden off-screen window..."
                    )
                    page.quit()
                    page = None
                    continue
                raise

        del password

        log("\nOpening Subject Attendance...")
        page.get(ATTENDANCE_URL)
        check_portal(page, wait_seconds=CLOUDFLARE_WAIT)

        if not page.ele("#attendanceForm", timeout=15):
            check_portal(page, wait_seconds=5)
            raise RuntimeError("Attendance form not found.")

        log(f"Program: {PROGRAM} | Term: {TERM} | Section: {SECTION}")
        log(f"Roll number: {USERNAME}")

        for index, subject in enumerate(SUBJECTS, start=1):
            log(f"\n[{index}/{len(SUBJECTS)}] {subject}")

            try:
                report = get_report(page, subject)

                if (report["subject"].strip().casefold()
                        != subject.strip().casefold()):
                    raise ValueError("Unexpected subject returned.")

                record = parse_report(report)
                results.append(record)

                log(
                    f"  SUCCESS: {record['Attended']}/"
                    f"{record['Total Classes']}"
                )

            except (TimeoutError, ValueError) as error:
                log(f"  FAILED: {error}")
                errors.append({"Subject": subject, "Error": str(error)})

            time.sleep(1)

    except Exception as error:
        log(f"\nERROR: {type(error).__name__}: {error}")
        errors.append({
            "Subject": "Portal",
            "Error": (
                str(error) if isinstance(error, RuntimeError)
                else type(error).__name__
            )
        })

    finally:
        if page:
            page.quit()

    if results:
        print_summary(results)
        save_excel(results, errors)
    else:
        log("\nNo attendance records retrieved.")

    print("\n" + "=" * 65)
    log(f"Successfully fetched: {len(results)}/{len(SUBJECTS)}")
    log(f"Errors: {len(errors)}")
    log(f"Execution time: {time.monotonic() - start:.2f} seconds")
    print("=" * 65)

    if errors:
        sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except PermissionError:
        print("Close attendance.xlsx in Excel and try again.")
        sys.exit(1)
    except KeyboardInterrupt:
        print("\nExecution cancelled.")
        sys.exit(1)