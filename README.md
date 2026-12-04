# AppBuildShelf

[简体中文](README.zh-CN.md)

![AppBuildShelf Overview](assets/readme/en/hero-banner.png)

A lightweight, self-hosted mobile app distribution platform for small teams. Manage Android APK and iOS IPA test builds with a first-run setup wizard, per-app install gates, and dedicated release install pages.

Built with TypeScript, Express, EJS, and SQLite. Runs as a single instance with an isolated package storage directory.

## Features

- **Multi-app & release management**: Manage Android (APK) and iOS (IPA) test builds in one place with custom app icons (PNG / WebP / JPEG up to 2 MiB via picker, drag-and-drop, or clipboard paste), environments, version numbers, build numbers, release notes, and easy editing or cleanup.
- **Dedicated install pages & QR codes**: Every release gets its own shareable install page and QR code -- testers can scan and install without an admin account, with an optional per-app toggle to display previous releases.
- **Per-app access control**: Set each app to **Public**, **Password**, or **Question & Answer** access, copy share credentials in one click, and revoke previous access immediately whenever rules change.
- **Protected package downloads**: Downloads use short-lived links issued from the install page to prevent direct hotlinking and scraping while keeping Android downloads and iOS over-the-air installation seamless.
- **Guided first-time setup & password recovery**: Initialize the admin account right in the browser on first launch with no preconfigured passwords, and safely recover access via server configuration if the password is forgotten.
- **Branding & localization**: Customize the site name, logo, and footer, and choose between English and Chinese interfaces with your preferred time zone.

## Screenshots

### Mobile Install Flow (Access Gate -> One-Tap Install -> Release History)

![Mobile Install Flow](assets/readme/en/mobile-install.png)

### App Overview & Per-App Access Control

![App Overview](assets/readme/en/apps-overview.png)

### Release Archive & Package Upload

![Release Archive and Upload](assets/readme/en/app-releases.png)

### Release Detail, QR Code & One-Click Share Copy

![Release Detail and QR Share](assets/readme/en/release-share.png)

<details>
<summary>More screenshots: First-Run Setup Wizard &amp; System Settings</summary>

#### Guided First-Run Setup (`/setup`)

![First-Run Setup Wizard](assets/readme/en/first-run-setup.png)

#### System Settings (`/settings`)

![System Settings](assets/readme/en/system-settings.png)

</details>

## Quick Start

### Option 1: Run with Node.js

Requires Node.js 24 (exact version pinned in [.nvmrc](.nvmrc)). Run from the project root:

```sh
git clone https://github.com/xiguanang/app-build-shelf.git
cd app-build-shelf
nvm use
npm ci --ignore-scripts
cp -n .env.example .env
```

No required environment variables are needed for local development. Start the dev server directly:

```sh
npm run dev
```

Open `http://localhost:3000` to finish the `/setup` wizard (admin credentials, site name/footer, optional public URL, and auto-detected allowed origins). You can update all site settings or change the admin username and password anytime under **System Settings** (`/settings`).

For production builds with Node.js:

```sh
npm run build
npm start
```

For local build-and-upload deployment, env file vs. inline environment injection, and `systemd` / PM2 setup, see the [Deploy with Node.js Wiki Guide](https://github.com/xiguanang/app-build-shelf/wiki/Deploy-with-Node).

### Option 2: Run with Docker Compose

The repository includes [Dockerfile](Dockerfile) and [compose.yaml](compose.yaml). The container runs as the non-root `node` user and stores all runtime data in `/data`.

1. Prepare a persistent data directory on the host writable by the container `node` user (UID/GID `1000` by default):

```sh
mkdir -p /srv/app-build-shelf/data
chown 1000:1000 /srv/app-build-shelf/data
```

2. Create an environment file outside the repository (e.g. `/srv/app-build-shelf/app.env`):

```dotenv
APP_BUILD_SHELF_DATA_DIR=/srv/app-build-shelf/data
APP_BUILD_SHELF_PORT=3000
TRUSTED_PROXY_CIDRS=127.0.0.1/32
APP_LOCALE=en
TIME_ZONE=UTC
```

3. Build and start the container:

```sh
docker compose --env-file /srv/app-build-shelf/app.env config --quiet
docker compose --env-file /srv/app-build-shelf/app.env build
docker compose --env-file /srv/app-build-shelf/app.env up -d
```

By default, `compose.yaml` binds `127.0.0.1:3000` for a reverse proxy running on the host. If your reverse proxy runs in Docker, attach it to a shared Docker network and remove the host `ports` mapping.

## Configuration

`npm run dev` and `npm start` load `.env` from the working directory; existing process environment variables take precedence. Restart the service after changing infrastructure environment variables. Site name, footer, logo title visibility, public site URL, allowed admin origins, release environments and build tags, max upload size (MiB), admin session lifetime (days), and display time zone are persisted in SQLite and take effect immediately via `/setup` and **System Settings** (`/settings`).

| Variable | Description and default |
| --- | --- |
| `SESSION_SECRET` | Optional. If set, must be canonical Base64 encoding of at least 32 random bytes. Auto-generated during `/setup` and stored in SQLite when empty. |
| `PASSWORD_RESET_ENABLED` | Optional boolean, default `false`. Set to `true` only during emergency admin password recovery. |
| `PASSWORD_RESET_SECRET` | Required when `PASSWORD_RESET_ENABLED=true`, at least 16 characters. |
| `APP_LOCALE` | Optional display language: `zh-CN` (default) or `en` (accepts aliases such as `zh`, `en-US`). Invalid values fail fast on startup. |
| `TIME_ZONE` | Optional IANA time zone seed for initial `/setup` or legacy migration (e.g. `UTC`, `Asia/Shanghai`). Leave empty to follow the server's own time zone; once initialized, manage it in **System Settings**. |
| `DATA_DIR` | Optional absolute path. Defaults to `data/` under the project root (`/data` inside Docker). |
| `NODE_ENV` | `development` locally, `production` for production. |
| `HOST`, `PORT` | Defaults: `127.0.0.1`, `3000`. |
| `TRUSTED_PROXY_CIDRS` | Comma-separated trusted reverse proxy IPs / CIDRs. Required in `compose.yaml`; none trusted by default when running via Node. |
| `UPLOAD_TIMEOUT_SECONDS` | Upload timeout in seconds. Default: `1800`. |
| `SHUTDOWN_TIMEOUT_SECONDS` | Graceful shutdown timeout in seconds. Default: `30`. |
| `ALLOWED_ORIGINS` | Optional operational fallback allowlist. Usually managed in System Settings; when set, merged with the database allowlist to recover from domain changes. |
| `APP_BUILD_SHELF_DATA_DIR` | Docker Compose only: required absolute host path mounted to `/data`. |
| `APP_BUILD_SHELF_PORT` | Docker Compose only: host loopback port mapped to container port `3000`. Default: `3000`. |

## Usage & Access Model

1. Complete `/setup` on first launch; the setup route is permanently disabled afterward and admins sign in at `/login`.
2. Create an app, choose its installation mode (Public / Password / Question & Answer), and optionally enable release history display on the install page. For iOS apps, configure the fixed Bundle ID.
3. Upload an APK or IPA to generate a release install page (`/s/:releaseId`) and QR code.
4. Testers do not need an admin account. Opening `/s/:releaseId` or scanning the QR code verifies the app's install rule (cached in an `HttpOnly` cookie for 2 hours and invalidated immediately if the admin changes the rule or credentials).
5. All package and iOS manifest endpoints require a valid 15-minute signed token; bare direct URLs return HTTP 403.

> **iOS note**: iOS OTA installation requires a device-reachable HTTPS origin with a trusted certificate and a properly signed IPA. This platform does not build, resign, or provision apps.

## Operations

### Reverse Proxy & HTTPS

- Production deployments require HTTPS (for Secure cookies and iOS OTA installation).
- Preserve the original `Host` header, overwrite client-supplied forwarding headers at the proxy edge, and list only your actual proxy IPs / CIDRs in `TRUSTED_PROXY_CIDRS`.
- Raise the proxy request body limit slightly above `MAX_PACKAGE_BYTES` (e.g. `260m` for the 250 MiB default), disable request buffering for uploads, and ensure proxy read/send timeouts cover large uploads.
- Do not expose `/healthz` to the public internet, and never serve `DATA_DIR` as a static directory.

### Resetting a Forgotten Admin Password

1. Temporarily set `PASSWORD_RESET_ENABLED=true` and `PASSWORD_RESET_SECRET` (at least 16 random characters) in `.env` or container environment, then restart (or recreate the container).
2. Open `/reset-password`, verify the reset secret, and set a new password within 10 minutes. All existing sessions are invalidated immediately.
3. Verify login with the new password, then immediately set `PASSWORD_RESET_ENABLED=false`, clear `PASSWORD_RESET_SECRET`, and restart.

### Data Persistence & Backup

All state lives inside `DATA_DIR` (`app.sqlite`, WAL/SHM files, and `packages/`). Before backing up, stop the service cleanly so SQLite flushes pending writes, then archive the entire `DATA_DIR` as a single consistent snapshot.

## Development

```sh
npm run typecheck
npm test
```

`npm test` builds the project first and runs Node.js tests against isolated temporary directories and loopback servers.

## Feedback & License

Bug reports and suggestions are welcome via [Issues](https://github.com/xiguanang/app-build-shelf/issues) (please sanitize logs and never attach `.env`, credentials, databases, or private packages).

Licensed under the [MIT License](LICENSE), Copyright (c) 2026 西瓜馕. Inline Apple and Android platform icons are derived from Tabler Icons under the MIT License ([public/platform-icons.LICENSE.txt](public/platform-icons.LICENSE.txt)).
