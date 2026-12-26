<div align="center">

# NAIS3 Web

<img src="build/icon-win.png" width="128" alt="NAIS3" />

**A fork that runs NAIS3 as a Docker server, used from a PC, tablet, or phone browser**

[![Docker](https://github.com/soira237-risu/NAIS3/actions/workflows/docker.yml/badge.svg?branch=web)](https://github.com/soira237-risu/NAIS3/actions/workflows/docker.yml)
[![Image](https://img.shields.io/badge/ghcr.io-nais3-2496ED?logo=docker&logoColor=white)](https://github.com/soira237-risu/NAIS3/pkgs/container/nais3)
[![License](https://img.shields.io/badge/License-GPL--3.0-blue)](LICENSE)

[한국어](README.md) · English

</div>

---

[NAIS3](https://github.com/sunanakgo/NAIS3) is a desktop app for NovelAI image generation. This repository is an unofficial fork that runs it in a Docker container on a NAS or other server. The server does the generating and saving, so the queue keeps going after you close the browser, and every device opens the same workspace.

> [!WARNING]
> **The app has no login.** Anyone who can reach it can generate images with your registered NovelAI account. Do not expose the port to your LAN or the internet; use it only inside a private network such as [Tailscale](https://tailscale.com/).

For the desktop app (Windows and macOS), use the [upstream releases](https://github.com/sunanakgo/NAIS3/releases). This fork does not publish desktop installers.

## What this fork changes

- **Docker server** — The app's main process runs on Node.js without Electron. GitHub Actions builds and tests the image, then publishes it to GHCR.
- **Phone and tablet layouts** — Bottom tabs on phones and two columns on tablets, with pinch zoom, touch reordering, and back-button support. It can be installed to the home screen as a PWA.
- **Files through the browser** — Uploads and downloads replace the desktop file dialogs, including saving images and importing or exporting `.nais` backups.
- **Queue kept across restarts** — Unfinished items are saved. After a restart they come back on hold, and you choose whether to resume.
- **Anlas protection on failures** — A request that may already have been charged is never resent automatically. Account or balance errors and repeated failures stop the queue.
- **Less traffic** — Responses are compressed, and thumbnails and full images are reused from the browser cache.

Generation, image-to-image, inpainting, character prompts, fragments, Vibe Transfer, scene mode, Director tools, and the rest work as they do upstream. See the [upstream README](https://github.com/sunanakgo/NAIS3/blob/main/README.en.md) for the full feature list.

### Not available on the web

- The embedded web browser, opening folders in the file manager, and in-app updates
- Changing the save folder in the app's settings (Docker volumes set it)
- Inpaint mask editing and Director tools on phones (use a tablet or PC)

## Quick start

You need Docker on an x86-64 (amd64) machine. There is no ARM image.

```sh
docker run -d --name nais3 \
  -p 127.0.0.1:8585:8080 \
  -v nais3-data:/data \
  ghcr.io/soira237-risu/nais3:latest
```

Open <http://127.0.0.1:8585> on the same computer and register your NovelAI token. This setup stores the token unencrypted, so use the installation below for a server you intend to keep.

## Install on a NAS or server

This needs Docker Compose v2. The paths below are Synology examples.

**1. Download the files**

```sh
mkdir -p /volume1/docker/nais3 && cd /volume1/docker/nais3
base=https://raw.githubusercontent.com/soira237-risu/NAIS3/web/deploy
curl -fsSLO $base/docker-compose.yml
curl -fsSLO $base/nas-deploy.sh
curl -fsSL $base/.env.example -o .env
chmod 600 .env && chmod +x nas-deploy.sh
```

**2. Fill in `.env`**

| Variable | Meaning |
|---|---|
| `NAIS3_DATA_DIR` | Folder for the database, backups, and library. Must be a local volume, not SMB or NFS |
| `NAIS3_PICTURES_DIR` | Folder for generated images |
| `PUID` / `PGID` | Owner of both folders. Check with `id <user>` |
| `NAIS_SECRET_KEY` | Key that encrypts your NovelAI tokens. Generate it with `openssl rand -base64 32` and keep a copy; if you lose it, you must register the tokens again |
| `NAIS_ALLOWED_HOSTS` | Host names the server accepts, e.g. `nas.example.ts.net` |
| `NAIS3_MEM_LIMIT` | Container memory limit. Default `768m` |

Comments in [`.env.example`](deploy/.env.example) describe the other variables.

**3. Start it**

```sh
sudo ./nas-deploy.sh
```

The script prepares the folders, pulls the image, starts the container, and waits until it is healthy.

**4. Connect from other devices**

The port is open only to the server itself (`127.0.0.1`). With Tailscale, run this on the server:

```sh
sudo tailscale serve --bg --https=8443 http://127.0.0.1:8585
```

Devices on the same tailnet can then open `https://<server's tailnet name>:8443/`. Copying images to the clipboard, notifications, and home screen installation need an HTTPS address like this one.

### Moving from the desktop app

Export a `.nais` backup from the desktop app, then import it on the web under Settings → Storage. The server restarts by itself after the restore. `NAIS_UPLOAD_LIMIT_MB` sets the upload limit (512 MB by default).

### Updating and rolling back

```sh
sudo ./nas-deploy.sh                 # update to the latest version
sudo ./nas-deploy.sh <commit SHA>    # run a specific version
```

Image tags are `latest` and the full 40-character commit SHA on the `web` branch. If a newer version changed the database format, an older one may not be able to open it, so make a backup before updating.

## Development

Use Node.js 22.13 or later and the pnpm version pinned in `package.json`.

The server commands need `NAIS_DATA_DIR`. Point it at a development folder, never at data you use.

```bash
pnpm install
export NAIS_DATA_DIR=/tmp/nais3-dev
pnpm run build:server-all   # Build the server and web client
pnpm run start:server       # Run the built server (127.0.0.1:8080 by default)
pnpm run dev:server         # Development mode (http://127.0.0.1:5273)

pnpm run typecheck
pnpm test                   # Unit and SQLite tests
pnpm run test:server        # Server generation flow against a fake NovelAI

docker build -f deploy/Dockerfile -t nais3 .
```

| Path | Contents |
|---|---|
| `src/server/` | HTTP server and Electron replacement modules |
| `src/renderer/src/server-client/` | Browser client and PWA |
| `deploy/` | Dockerfile, Compose file, and deployment scripts |

`main` mirrors upstream; this fork's work is on `web`.

## Upstream project

NAIS3 is made by [sunanakgo](https://github.com/sunanakgo). For questions about the original app or to support its author, use their [Discord](https://discord.gg/29XXFxHhyu) and [Patreon](https://www.patreon.com/c/sunakgo). Problems specific to the Docker or web version belong to this fork, so please do not report them to the upstream author.

Upstream used **SDStudio** and **NAIA 2.0** as references for understanding the NovelAI API.

## License

Distributed under the [GNU General Public License v3.0](LICENSE), the same as upstream.
