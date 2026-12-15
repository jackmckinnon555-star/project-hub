# Project Hub · Mission Control

A launch deck for **every** project on this machine — TRA web apps, standalone tools, the internal
dashboard, design archives, and the media/game-asset folders on the OneDrive Desktop. Nothing is
moved; the hub is a catalog that links to where things already live.

## Always fully updated

The hub **auto-scans** `D:\Claude` and the Desktop on every load (and every 30 s while open):

- **New folders appear on their own** in a "Discovered" sector with a NEW badge. If the folder has a
  dev config in `.claude\launch.json`, it's immediately launchable; otherwise it gets Folder/VS Code
  buttons until you curate it.
- **Deleted folders drop off** (curated entries whose paths vanished show in an amber banner).
- **Git status is read live** — each repo card shows its current branch (`⎇ main`) or a detached-HEAD warning.
- **`D:\Claude\PROJECTS.md` regenerates itself** whenever the catalog changes — never hand-edit it.
- The **↻ Rescan** button forces a fresh scan on demand.

`projects.json` is now *curated overrides only* (names, descriptions, categories, app/prod blocks);
the catalog itself comes from disk.

## How to use it

Double-click **Project Hub** on the desktop. That:

1. starts a tiny local server (hidden) on `http://localhost:7777`, and
2. opens it in your browser.

The deck has a live stats strip (Cataloged / Live now / Apps ready / New discoveries), sound effects
(🔊 toggle in the header — synthesized in-browser, muted state remembered), and a subtle starfield
that respects `prefers-reduced-motion`.

Each project is a card. Buttons depend on the project type:

- **Desktop apps** (TRA Trading, TRA Leads, TRA Screen Pop, Sharded Graham) → **▶ Open App** (launch the built/installed
  exe) · **⬇ Installer** (run the setup, when one exists) · **🔨 Build App** (when the exe isn't built yet) · Start dev · VS Code · Open folder
- **Web apps** (TrendScout, Comment Scout, Video Analyzer, Production site) → **↗ Live site** (when you've set the
  deployed URL) · **▶ Preview prod build** (serves the built `dist/` locally and opens it) · Start dev · VS Code · Open folder
- **Design archives** → 📁 Open folder (and Start dev server for the thumbnail generator)
- **Media / game-asset folders** → 📁 Open folder

"Start dev server", "Build App", and "Preview prod build" run **hidden in the background — no terminal window
appears**. Their output is captured to `logs/<key>.log`. "Open App" and "Installer" launch the real `.exe` directly
(GUI apps, no console). **Installer** is confirmation-gated so you don't trigger a reinstall by accident.

Because there's no terminal to `Ctrl-C`, each running server shows an inline **● dev :5176 ↗** chip with a **■ Stop**
button (tree-kills the process and frees the port) and a **📄 Logs** button (live-tails the log in a modal). Builds
have no port, so their progress/stop live in the **Logs** modal that opens automatically when a build starts; when the
build finishes, the card flips to **Open App** on its own.

Logs are plain files under `project-hub\logs\` — you can also tail them directly:
`Get-Content project-hub\logs\dev-tra-trendscout.log -Wait -Tail 40`.

## Files

| File | Role |
|---|---|
| `discover.js` | Auto-sync engine — scans disk, classifies folders, reads git, merges launch.json + overrides, regenerates PROJECTS.md. |
| `projects.json` | Curated overrides (names, one-liners, categories, dev/app/prod blocks) + optional `ignore` list. |
| `server.js` | Zero-dependency Node server (no `npm install`). Serves the UI + locked-down action endpoints. |
| `hub.html` | Mission Control UI (vanilla JS, dark launch-deck theme, WebAudio sounds, starfield). |
| `start-hub-hidden.vbs` | Starts the server hidden (single-instance) and opens the browser. |
| `hub.ico` | The desktop icon. |

## Safety

- The server binds to **127.0.0.1 only**.
- The browser never sends a file path or command — only a project **id**, which the server resolves
  against `projects.json`. Unknown ids and cross-site posts are rejected. Folder-only projects can't
  be told to "start a dev server."

## Add a project

Just create the folder — it appears in the **Discovered** sector on the next scan (≤30 s, or hit ↻ Rescan).
To make it launchable and nicely labeled:

1. Add a dev config to `.claude\launch.json` (command + port) — the hub picks it up automatically, or
2. Add a curated entry to `projects.json` (copy an existing one; keep `id` lowercase-kebab) for a
   custom name, one-liner, category, and app/prod blocks.

`PROJECTS.md` updates itself — never edit it by hand. To hide a folder from the hub, add its name to
the `ignore` array in `projects.json`.

## Recreate the desktop shortcut

```powershell
$ws  = New-Object -ComObject WScript.Shell
$lnk = $ws.CreateShortcut((Join-Path "$env:USERPROFILE\OneDrive\Desktop" 'Project Hub.lnk'))
$lnk.TargetPath       = "$env:SystemRoot\System32\wscript.exe"
$lnk.Arguments        = '"D:\Claude\project-hub\start-hub-hidden.vbs"'
$lnk.WorkingDirectory = 'D:\Claude\project-hub'
$lnk.IconLocation     = 'D:\Claude\project-hub\hub.ico,0'
$lnk.Description      = 'Launch the Project Hub catalog'
$lnk.Save()
```
