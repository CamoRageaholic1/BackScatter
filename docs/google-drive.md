# Google Drive

Load `.sor` files straight from Google Drive instead of downloading them first: from the page (a Google
Drive panel under the drop zone), the REST API, the MCP tools, or the CLI. The CLI also reads VETRO
GeoJSON exports and mappings from Drive.

What it does and does not do:

- **Read-only.** OAuth scope `drive.readonly`. It lists folders, reads file metadata and downloads files.
  Nothing is ever written, moved, shared or deleted in Drive.
- **Only the folders you name.** `GDRIVE_FOLDER_IDS` (folders, with everything under them) and
  `GDRIVE_DRIVE_IDS` (whole shared drives). Every file is checked before it is listed or read: the file,
  or one of its parent folders, must be one of those. A search never returns anything outside them, and a
  shortcut in an allowed folder that points outside is neither listed nor read. This holds whatever the
  credential itself could see.
- **Only `.sor` files** for traces (and `.geojson` / `.json` for the CLI's GeoJSON import), within
  `MAX_UPLOAD_MB`. Google Docs, Sheets and other native files are refused. The size is checked from the
  metadata before downloading and again while reading.
- **In memory.** A file is read into memory and analyzed exactly like an upload. It is written to disk
  only if you set `PERSIST_DIR` (as for uploads). The CLI never saves a copy of the source file.
- **Audited.** Each load writes an `upload` audit record with the Drive file id (never its content).

## Before you turn it on at work

This reads company files through Google's API instead of through your managed browser. Have your Google
Workspace admin approve it: the OAuth client (or service account) is visible and controllable in the
Admin console's API controls (under Security), and if third-party access is restricted, it will not work
until they allow it. That approval is what makes this a sanctioned integration rather than a way around your
download controls.

## Option A: a service account (for the server)

Best for a deployed service: it can only read what you share with it.

1. In a Google Cloud project your company controls, enable the **Google Drive API** and create a
   **service account**. Create a JSON key for it and store it as a secret on the server (never in the repo).
2. Share the folder that holds the traces with the service account's email (Viewer is enough), or add it
   as a member (Viewer) of the shared drive. If your org blocks sharing outside the domain, your admin can
   allow this one account.
3. Configure:

   ```sh
   GDRIVE_SERVICE_ACCOUNT_FILE=/run/secrets/gdrive-sa.json
   GDRIVE_FOLDER_IDS=<folder id or link>[,<another>]
   GDRIVE_DRIVE_IDS=<shared drive id>              # optional, whole shared drives
   ```

Optional: `GDRIVE_IMPERSONATE=user@company.com` makes the service account act as that user through
domain-wide delegation. Only a Workspace admin can grant that (for the `drive.readonly` scope); prefer
sharing the folder instead.

## Option B: your own login (for the CLI on your machine)

1. In the Cloud project, configure the OAuth consent screen as **Internal** (your Workspace only) and
   create an OAuth client of type **Desktop app**. Download its JSON.
2. Configure and sign in once:

   ```sh
   export GDRIVE_OAUTH_CLIENT_FILE=~/.config/backscatter/gdrive-client.json
   export GDRIVE_TOKEN_FILE=~/.config/backscatter/gdrive-token.json
   export GDRIVE_FOLDER_IDS=<folder id or link>
   npx tsx src/cli.ts drive login        # prints a Google link; sign in and allow read-only access
   ```

   The login runs on `127.0.0.1` with PKCE and a state check, and writes the refresh token to
   `GDRIVE_TOKEN_FILE` with mode 0600. Treat that file as a password. To revoke it, remove the app in your
   Google account's security settings and delete the file.

## Use it

```sh
npx tsx src/cli.ts drive status                  # the account, and each folder it may read
npx tsx src/cli.ts drive ls                      # the configured folders
npx tsx src/cli.ts drive ls <folder id or link>  # subfolders and .sor files, newest first
npx tsx src/cli.ts drive ls --q F12              # files whose name starts with F12, inside the folders
npx tsx src/cli.ts locate drive:<file id>        # or a drive.google.com link; also analyze and ask
npx tsx src/cli.ts geojson inspect drive:<id>    # a VETRO GeoJSON export on Drive
npx tsx src/cli.ts geojson import drive:<id> --mapping drive:<id> --out ./routes
```

On the page, the Google Drive section sits in the File card under the drop zone. Until Drive is set up it
says what is missing (the API key, or these settings); once it is, browse the folders, search by name, or
paste a link, then pick a `.sor` file. REST: `GET /v1/drive`, `GET /v1/drive/files`,
`POST /v1/drive/import` (see [api.md](api.md)). MCP: `drive_list` and `drive_import`.

The small-model agent (`/v1/ask`) cannot reach Drive by itself: a person picks the file, and the agent
works on the loaded trace, as with an upload.

## Settings

| env | what |
|---|---|
| `GDRIVE_SERVICE_ACCOUNT_FILE` | Service account key JSON (option A) |
| `GDRIVE_IMPERSONATE` | Optional: a user the service account acts as (domain-wide delegation) |
| `GDRIVE_OAUTH_CLIENT_FILE`, `GDRIVE_TOKEN_FILE` | Desktop OAuth client JSON and where `bsx drive login` keeps the refresh token (option B) |
| `GDRIVE_FOLDER_IDS` | Folders (ids or links) files may be read from, with everything under them |
| `GDRIVE_DRIVE_IDS` | Shared drives (ids or links) files may be read from |
| `GDRIVE_ALLOW_TEST_ENDPOINTS`, `GDRIVE_API_BASE`, `GDRIVE_TOKEN_URL`, `GDRIVE_AUTH_URL` | Test doubles only; refused in production. Without them the only hosts contacted are `www.googleapis.com`, `oauth2.googleapis.com` and (for your browser during login) `accounts.google.com`. |

Without folders, Drive stays off and `/v1/status` says so.
