# Mess Menu setup

The Node API exports the private Google workbook using Drive and reads the
`Menu` worksheet with ExcelJS. Only signed-in college users can call
`GET /api/mess-menu`. Each API caches the parsed week in memory for ten minutes.
If a refresh fails, the API marks its last successful menu as stale.

The Term III timetable also uses this authorization. The college account
must be able to download the [Term III workbook](https://docs.google.com/spreadsheets/d/1QSTf1u-FzmCiWboyY68bi_ZIcBykYt9o/edit).
The API downloads that XLSX directly and parses the Source tab every ten
minutes. The menu and timetable have separate caches. Keep the Drive
secret on both Node deployments.

## One-time authorization

1. On your computer, keep the existing desktop OAuth file at
   `server/credentials.json`. The helper uses the Python packages
   `google-auth-oauthlib` and `google-api-python-client` from the project’s
   existing Drive workflow. Google Drive API must be enabled for this client.
2. From the repository root run `python server/setupMessMenu.py` and select
   a college account that can open and download the sheet. The requested
   Drive permission allows reading **all files accessible to that account**.
   Prefer an account with limited access if one is available. The API uses
   fixed workbook IDs and accepts no file ID from the browser.
3. After verifying the export, the helper writes `server/mess-menu.local`.
   This file contains a refresh token. Keep it private and out of Git.
   Restart the local Node API to use it.

## Render

On **each Node API** open Environment and add a secret file named
`mess-menu.local` with the generated JSON as its contents. Deploy both APIs
and the Vercel client with the new code. The Docker relays and Vercel do not
need the secret. The Term III timetable no longer uses the Apps Script bridge.

Open Mess Menu with a college login and compare a day with the sheet.
If Google revokes access, repeat authorization, replace both secret files
and restart both APIs. Never send the secret in chat or place it in a
client-side environment variable.
