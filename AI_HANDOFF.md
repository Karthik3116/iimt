# IIM Trichy PGPM Portal

Source snapshot `9d46280` on `main` in [Karthik3116/iimt](https://github.com/Karthik3116/iimt). This describes the checked-out source. Check the deployed commits separately.

## Start here

Students sign in with Google to view section timetables, manage to-dos, check McGraw Hill assignments and fetch attendance from the IIM Trichy OLT portal. There is also an admin dashboard. The main reliability requirement is to keep using the last working service across users and restarts when Render suspends a service. Switch again only when needed.

**The Node API and the Docker attendance relay have independent failover.** An API can serve the timetable and still fail to fetch attendance. The first issue to investigate in this snapshot is a mismatch in the relay health response, detailed below.

## What runs where

| Component | Deployment | Code |
|---|---|---|
| React website and serverless functions | https://iimtrichy.vercel.app | `client/` |
| Primary Node API | https://iimt-7iy6.onrender.com | `server/` |
| Secondary Node API | https://iimt-yfro.onrender.com | `server/` |
| Primary attendance relay | https://iimt-docker.onrender.com | `olt-relay/` |
| Secondary attendance relay | https://iimt-docker-fallback.onrender.com | `olt-relay/` |
| Shared MongoDB | Private connection string | Both Node APIs, optionally the Vercel resolver |

```text
React app ── /api/backend on Vercel ── selects an API
    │
    └── Axios requests directly to the selected Node API
           ├── MongoDB                 users, to-dos, analytics, routing
           ├── Google Drive            Term III timetable and mess menu → ExcelJS → separate caches
           ├── McGraw Hill Connect     assignments and scheduled checks
           ├── Brevo                   email notifications
           └── selected Docker relay   Chromium → OLT → attendance JSON
```

## Source map

| Path | Responsibility |
|---|---|
| `client/src/main.jsx` | React entry point and service worker registration. |
| `client/src/App.jsx` | Google sign-in, session, tabs, section, term, timetable, API calls and shared UI state. The main route is `/`, assignments use `/assign`, and admin uses `/admin`. |
| `client/src/AttendanceTab.jsx`, `CredentialForm.jsx` | Attendance controls, results, elapsed time, error messages and OLT account linking. |
| `client/src/AssignmentsTab.jsx`, `TodoWidgets.jsx`, `Admin.jsx` | Assignment, task and admin views. |
| `client/src/config.js`, `origins.js`, `routing.js`, `backendHealth.js` | API configuration, known Render origins, Axios interceptors and direct health discovery. |
| `client/src/injectedStyles.js`, `App.css`, `index.css` | UI styling. A substantial portion is injected by JavaScript. |
| `client/public/sw.js` | Pass-through fetch handler. Chrome can display “from service worker” for a backend error. |
| `client/api/backend.js` | Vercel function for reading and changing the active Node backend. |
| `client/api/olt-fetch.js` | Older Vercel relay implementation. The default attendance flow uses Render Docker instead. |
| `server/index.js` | Express entry point, middleware, Google token verification, JWTs, Mongoose models, API routes, timetable cache, assignment watcher and keep-alive jobs. |
| `server/oltRelay.js` | Selects the Docker relay, verifies health, remembers the selection and forwards attendance requests. |
| `olt-relay/app.py` | FastAPI service. Uses DrissionPage with Chromium in this snapshot. See `olt_fetch`, `scrape_olt`, `login`, `fetch_parallel`, `run_step` and `format_report`. |
| `olt-relay/Dockerfile`, `requirements.txt` | Python 3.11, system Chromium and Uvicorn. The image copies only `app.py` as application code. |
| `olt-relay/Main_attend_Browser.py`, `Sample_run.py`, `test_sheet/` | Standalone scripts, experiments and artifacts. They are outside the normal production startup path. |

## How persistence works

1. The client asks Vercel `GET /api/backend` for the selected API. It reuses the selection in memory and remembers the last choice under `iimt_backend` in local storage. An eligible failure triggers `POST /api/backend` with the failed role. Concurrent requests share a check.
2. When Vercel can access MongoDB, it uses the `backendRouting` collection, document `_id: "active"`. The resolver coordinates probes with a lease and revision. Without direct DB access, it uses Render health checks and a short-lived in-memory choice. The browser also has a discovery fallback.
3. Node exposes `GET /health/ready` and `POST /health/takeover`. The standby checks its peer before promoting itself. Scheduled jobs use the active backend role.
4. The Node process independently selects a Docker relay. Its MongoDB record is in the same collection under `_id: "oltRelay"`. It verifies the saved choice at startup and on the four-minute keep-alive timer. A healthy secondary stays selected even after the primary recovers.
5. Both Node deployments need the same database and JWT secret. Sharing the database preserves durable data. Timetable caches, attendance progress, browser sessions and in-flight requests are process-local. Attendance results are held in React state. A page reload can require another fetch.

## Trace a Fetch Now request

1. `POST /api/auth/google` exchanges a Google credential for the app session. The client uses a Bearer JWT for protected API calls.
2. `POST /api/user/olt-credentials` stores the OLT username and an encrypted password on the MongoDB user. The password encryption key depends on `JWT_SECRET`.
3. `AttendanceTab.jsx` invokes `fetchAttendance` in `App.jsx`. It posts the selected term and section to `/api/attendance/fetch`. For Term III, the backend loads the student's elective and group from MongoDB, saved through `POST /api/user/elective`. The relay uses the regular section for seven core courses and the separate elective group for one additional course. Deploy both Docker relays before the Node APIs, then the client.
4. `fetchOltAttendance` in `server/index.js` calls `oltRelay.fetchAttendance`. Node sends `username`, `password`, `section` and `term` over HTTPS to the selected Docker service at `POST /api/olt-fetch`. The server supplies `x-relay-secret`. No relay secret belongs in browser code.
5. FastAPI checks the shared secret when configured, acquires a browser lock, starts Chromium, signs into OLT and loads the subject attendance page. It tries the subjects in parallel and processes missing reports individually. It closes the browser when finished.
6. The response has `success`, `section`, `term` and `results` keyed by subject. Each subject includes `classes`, `attended`, `total`, `percentage` and optionally `notStarted`. The UI computes the overall percentage from summed counts.

Errors marked `source: "olt-relay"` should not trigger a Node backend switch. Check for invalid credentials (400), a busy relay (429), an upstream failure (502) or timeout (504). Avoid repeating a login on ambiguous failures.

## Current debugging priorities

**1. Fix the health contract before testing logins.** At `9d46280`, Python's `GET /` returns `{"ok":true,"service":"olt-drission-relay","version":3}`. The Node selector requires `service === "olt-camoufox-relay"`. I reproduced the rejection locally using the v3 response for both relays. It produces `RELAY_ERROR` before any credentials are submitted. Support the known service names during migration, retain strict validation, and add tests for v3, mixed versions, HTML suspension responses and unknown services.

**2. Update stale tests.** `olt-relay/test_attendance.py` references removed Playwright and curl helpers including `browser_page`, `cf_requests` and `scrape_olt_curl`. Replace those fixtures with mocks for the current DrissionPage integration. The 11 JavaScript tests pass at this snapshot, but the Node relay fixture still uses the older service name.

**3. Verify deployments separately.** A previous deployment included the client changes only. Confirm the commit running on each Render service. Check both relay roots and the Node `/health/ready` response, including `active` and `oltRelay`. A healthy root alone does not prove that OLT login works.

**4. Separate OLT verification from infrastructure failures.** The last observed live test of the previous v2 relay reached the secondary Docker service and reported interactive verification from OLT. The live v3 outcome is unverified. If interactive verification is required, direct the user to [the official OLT attendance page](https://olt.iimtrichy.ac.in/SubjectAttendance). Do not automate verification challenges.

## Configuration and local development

| Location | Environment variables |
|---|---|
| Vite client | `VITE_API_BASE_URL`. Production defaults to the primary origin. The routing interceptor is installed only when the configured origin matches the primary. Local development defaults to `http://localhost:5000`. |
| Vercel functions | Optional `MONGO_URI` for direct routing access. The older Vercel relay reads `OLT_RELAY_SECRET`. |
| Node servers | `MONGO_URI`, `JWT_SECRET`, `ADMIN_PASSWORD`, `FRONTEND_URL`, `PORT`, `BACKEND_ROLE` set to `primary` or `secondary`. Render URL detection is also supported. |
| Node relay settings | `OLT_RELAY_URL`, `OLT_RELAY_FALLBACK_URL`, `OLT_RELAY_SECRET`, optional `OLT_RELAY_FALLBACK_SECRET`. URLs have defaults in `server/oltRelay.js`. |
| Docker | `OLT_RELAY_SECRET` matching the caller, `CHROME_PATH` and `PORT`. |
| Assignment watcher | `MHE_WATCH_*`, `MHE_PROXY`, `MHE_MIN_DUE_DATE`, `BREVO_API_KEY`, `MAIL_FROM_EMAIL`, `MAIL_FROM_NAME`. Use `MHE_WATCH_ENABLED=false` for isolated local tests. |

Run these from the repository root in separate terminals. Use a development database and local secrets. The root package does not start all services.

```sh
# Terminal 1
cd server
npm ci
node index.js

# Terminal 2
cd client
npm ci
npm run dev

# Terminal 3, optional local Docker relay
docker build -t iimt-olt ./olt-relay
docker run --rm -p 127.0.0.1:10000:10000 -e OLT_RELAY_SECRET iimt-olt
```

For isolated relay tests point both Node relay URL settings at `http://127.0.0.1:10000` to prevent use of a production backup. Vite alone does not execute the Vercel functions.

```sh
# From the repository root
node --test client/routing.test.js server/oltRelay.test.js
npm --prefix client run build
```

## Safe sharing

Share this handoff first. If more context is needed, share reviewed source files individually. Exclude environment files, credentials, tokens, cookies, network captures, student spreadsheets, login screenshots and raw logs. In particular, `server/test.js` contains a hardcoded database credential. Do not share or run it. Rotate the exposed credential and remove the literal from source. Review standalone scripts for embedded credentials before sharing.
