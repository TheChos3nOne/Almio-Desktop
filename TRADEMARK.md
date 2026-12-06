# Almio Trademark & Branding Policy

**Copyright (C) 2026 Almoukhtar Amiouni**

Almio Desktop's original source code additions, PartySync implementation, Cloudflare Workers relay, and UI enhancements are licensed under the **GNU General Public License v3.0** ([`LICENSE`](LICENSE)).

## Non-Grant of Trademark Rights (GPL v3.0 Section 7(e))

Pursuant to **Section 7(e)** of the GNU General Public License v3.0, the license grants permission to copy, modify, and redistribute the software code, but **does not grant any trademark, trade name, service mark, or branding rights** in **Almio** or **Almio Desktop**.

Specifically, you may **not** distribute modified versions, forks, or custom-built binaries/installers using:

- The name **"Almio"** or **"Almio Desktop"** (or confusingly similar variations such as *Almio Player*, *Almio TV*, *Almio Pro*, etc.),
- The Almio Neo-Prism logo, desktop/web icons, or splash screen artwork (`desktop-almio/images/almio.*`, `stremio-web/assets/images/logo.png`, `stremio-web/assets/images/stremio_symbol.png`, `stremio-web/assets/images/icon*.png`, `stremio-web/assets/images/maskable_icon*.png`, `stremio-web/assets/favicons/favicon.ico`),
- The official Windows single-instance IPC identifier (`//./pipe/com.almio.desktop.`) or application data folders (`%LOCALAPPDATA%\Almio\`, `%APPDATA%\Almio\`).

### Requirements for Forks & Modified Builds

If you fork this project or distribute modified builds, you must:

1. Rename the application in [`desktop-almio/src/stremio_app/constants.rs`](desktop-almio/src/stremio_app/constants.rs), [`desktop-almio/Cargo.toml`](desktop-almio/Cargo.toml), [`desktop-almio/build.rs`](desktop-almio/build.rs), [`stremio-web/src/index.html`](stremio-web/src/index.html), [`stremio-web/manifest.json`](stremio-web/manifest.json), and documentation.
2. Replace the Almio icons, splash image, and logo assets.
3. Change `IPC_PATH` and settings/WebView2 directory names to your own unique identifiers.
4. Keep the GNU GPL v3.0 license and source-availability obligations intact.

### Permitted Reference (Nominative Use)

You are free (and encouraged) to truthfully state that your project is *"Forked from Almio Desktop"* or *"Based on Almio"*, provided it is clear that your version is an independent build and not an official release of Almio.

## Upstream & Third-Party Notices

Inherited upstream code and bundled runtimes remain subject to their respective copyrights, trademarks, and licenses:

- [`Stremio/stremio-shell-ng`](https://github.com/Stremio/stremio-shell-ng) (desktop shell base)
- [`Stremio/stremio-web`](https://github.com/Stremio/stremio-web) (GPL-2.0)
- `libmpv` / `FFmpeg` (LGPL / GPL) and `stremio-runtime` / `server.js`
