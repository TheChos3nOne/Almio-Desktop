# Almio Desktop (PartySync)

Standalone Windows desktop streaming client (**Almio Desktop**) with built-in synchronized watch parties (**PartySync**), native MPV playback, local torrent/streaming server, and a free global **Cloudflare Workers + Durable Objects** sync relay.

> **Quick Download:** Grab [`Almio-Desktop-win-x64.zip`](https://github.com/TheChos3nOne/Almio-Desktop/releases/latest) from GitHub Releases, unzip, and run `Almio.exe` — no installation, Node.js, or official Stremio setup required. Runs safely side-by-side with Stremio Desktop.

## Features

- **Room Codes (`6` chars):** Create or join a room (`Party` button in the top bar or inside the player ControlBar).
- **Auto-Load Same Stream/Episode:** When the host opens any movie or episode stream, all guests automatically navigate to and load the exact same stream.
- **Play / Pause / Seek / Speed Sync:** Real-time synchronization with loop suppression and RTT clock compensation.
- **Drift Correction:** Soft `playbackRate` nudging (`±0.05x`) for small drift (`250 ms – 1.2 s`) and hard seeks above `1.2 s`.
- **Buffering Consensus:** If one viewer stalls/buffers on a torrent or slow connection, the room temporarily pauses (`"Waiting for <name> to buffer…"`) and resumes together once everyone is ready (with a 15-second deadlock timeout).
- **Live Chat, Participant List, & Host Failover:** In-drawer chat with unread badges + toast alerts, host-only control toggle, and automatic host promotion if the host leaves.

## Architecture

- [`desktop-almio/`](desktop-almio/) — Standalone Windows x64 desktop application (`Almio.exe`, Rust + WebView2 + `libmpv`, forked from `Stremio/stremio-shell-ng`) with an embedded local HTTP server (`127.0.0.1:18470`), bundled `stremio-runtime.exe`, isolated WebView2/AppData storage, and the live Cloudflare relay pre-configured.
- [`party-sync-cloudflare/`](party-sync-cloudflare/) — Serverless Cloudflare Workers + SQLite Durable Objects backend with WebSocket Hibernation (**recommended free hosting**, 0ms cold starts, global edge).
- [`party-sync-server/`](party-sync-server/) — Standalone Node.js + `ws` WebSocket server (`PORT=8787`, `/health` endpoint, `Dockerfile`, `render.yaml`) for local/LAN testing.
- [`stremio-web/`](stremio-web/) — Forked `Stremio/stremio-web` (`GPL-2.0`) with `src/services/PartySync/` (`PartySyncClient`, `PartySyncContext`, `usePartySyncPlayer`, `PartySyncDrawer`, `PartySyncOverlay`).
- [`start-partysync.ps1`](start-partysync.ps1) — One-command launcher that starts the sync server, serves `stremio-web`, and launches `stremio-shell-ng.exe --webui-url=http://localhost:8080`.

## Quick Start (Local)

```powershell
# 1. Start sync server, web UI, and Stremio Desktop v5
.\start-partysync.ps1
```

To test two clients side-by-side locally, launch Stremio Desktop v5 via `.\start-partysync.ps1` and open `http://localhost:8080` in a browser window (or another PC on your LAN using your machine's IP in PartySync's **Sync Server** setting, e.g., `ws://192.168.1.x:8787`).

## Playing With Friends Over the Internet

The Cloudflare Workers + Durable Objects relay is live and pre-configured as the default `PARTYSYNC_SERVER_URL` in `stremio-web`:

- **Live WebSocket Relay:** `wss://almio-party-sync.almio-partysync.workers.dev`
- **Health Endpoint:** `https://almio-party-sync.almio-partysync.workers.dev/health`

### Self-Host / Re-Deploy to Cloudflare Workers (Free Tier)

1. Deploy `party-sync-cloudflare/` to your free Cloudflare account (uses SQLite-backed Durable Objects + WebSocket Hibernation; no credit card required):
   ```powershell
   cd party-sync-cloudflare
   npm install
   npx wrangler login
   npx wrangler deploy
   ```
2. Note the deployed `wss://almio-party-sync.<your-subdomain>.workers.dev` URL printed by Wrangler.
3. Either paste that `wss://...` URL into PartySync's **Sync Server** setting inside the drawer, or override the default at build time:
   ```powershell
   cd ..\stremio-web
   $env:PARTYSYNC_SERVER_URL="wss://almio-party-sync.<your-subdomain>.workers.dev"
   $env:SERVICE_WORKER_DISABLED="true"
   corepack pnpm run build
   ```
4. **Host `stremio-web/build/`** on Cloudflare Pages, Netlify, GitHub Pages, or Vercel (or let each friend run `.\start-partysync.ps1` locally pointed at your `wss://` relay).
5. Launch Stremio Desktop v5 on each friend's PC with:
   ```powershell
   & "$env:LOCALAPPDATA\Programs\Stremio\stremio-shell-ng.exe" --webui-url="https://your-hosted-partysync.pages.dev"
   ```

*(Alternatively, you can deploy `party-sync-server/` to Render via `party-sync-server/render.yaml` or any Docker host via `party-sync-server/Dockerfile`.)*

## Standalone Almio Desktop App (`desktop-almio/`)

`desktop-almio/` packages a true standalone Windows x64 application (**`Almio.exe`**) that runs side-by-side with official Stremio Desktop (using its own `//./pipe/com.almio.desktop.` pipe, `%LOCALAPPDATA%\Almio\WebView2`, `%APPDATA%\Almio\`, bundled `stremio-runtime.exe`, and `NO_CORS=1`):

- **Launch directly (no install required):**
  ```powershell
  .\desktop-almio\dist\Almio\Almio.exe
  ```
- **Create Desktop & Start Menu shortcuts (optional):**
  ```powershell
  .\desktop-almio\dist\Almio\Create-Desktop-Shortcut.ps1
  ```
- **Share with friends:** Send `desktop-almio/dist/Almio-Desktop-win-x64.zip`. Friends just unzip and run `Almio.exe` (no Node.js, PowerShell launcher, or official Stremio install needed — it connects automatically to `wss://almio-party-sync.almio-partysync.workers.dev`).
- **Rebuild & re-package after editing `stremio-web` or `desktop-almio`:**
  ```powershell
  cd stremio-web
  $env:SERVICE_WORKER_DISABLED="true"
  corepack pnpm run build

  cd ..\desktop-almio
  .\package-almio.ps1
  ```

## Tests & Build

```powershell
# Run standalone desktop Rust unit tests (from VS x64 Build Tools env)
cd desktop-almio
cargo test --target x86_64-pc-windows-msvc

# Run Node WebSocket server integration tests
cd ..\party-sync-server
npm test

# Run Cloudflare Worker / Durable Object tests
cd ..\party-sync-cloudflare
npm test

# Build production stremio-web bundle
cd ..\stremio-web
$env:SERVICE_WORKER_DISABLED="true"
corepack pnpm run build
```

## License & Trademark

- Code original to **Almio Desktop** / **PartySync** is licensed under the **GNU General Public License v3.0** ([`LICENSE`](LICENSE)).
- The **Almio** name, Neo-Prism logos/icons, and official bundle identifiers are **not** granted under the code license — see [`TRADEMARK.md`](TRADEMARK.md) (GPL v3.0 Section 7(e)).
- Upstream bases remain under their respective licenses: [`Stremio/stremio-shell-ng`](https://github.com/Stremio/stremio-shell-ng) and [`Stremio/stremio-web`](https://github.com/Stremio/stremio-web) (`GPL-2.0`).
