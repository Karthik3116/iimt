"""One-time local authorization. Keep the generated file out of Git and the client."""
import json
from pathlib import Path

from google_auth_oauthlib.flow import InstalledAppFlow
from googleapiclient.discovery import build

root = Path(__file__).resolve().parent
scope = "https://www.googleapis.com/auth/drive.readonly"
flow = InstalledAppFlow.from_client_secrets_file(str(root / "credentials.json"), [scope])
auth = flow.run_local_server(
    host="127.0.0.1", port=0, prompt="consent", access_type="offline",
    authorization_prompt_message="Select your college account in the browser.",
)
if not auth.refresh_token or set(auth.granted_scopes or auth.scopes) != {scope}:
    raise SystemExit("Read-only offline access was not granted.")

# Verify that this account can export the private workbook before saving anything.
drive = build("drive", "v3", credentials=auth)
drive.files().export_media(
    fileId="1wqSZaxIO1eIitBvrwXwQSyALZ2AimF2Ew1lr1onXVac",
    mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
).execute()
secret = root / "mess-menu.local"
secret.write_text(json.dumps({
    "client_id": auth.client_id,
    "client_secret": auth.client_secret,
    "refresh_token": auth.refresh_token,
}), encoding="utf-8")
secret.chmod(0o600)
print("Verified menu access. Add mess-menu.local as a secret file on both API servers.")
