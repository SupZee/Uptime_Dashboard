# Uptime Telemetry Dashboard — Offline Edition

A fully local, single-PC build of the [Uptime Telemetry Dashboard](../README.md). No server on the internet, no Docker, no Cloudflare tunnel — everything runs on the same machine as the game.

## How it works

- **`server.py`** is a small local HTTP server. It has no access to the game at all — it just serves the dashboard files and stores your panel layouts and metric history/event log locally in `data/`.
- **`game-client.js`** runs in your browser and polls the game's own local API (`http://127.0.0.1:9875`) directly, building the same telemetry/save-data/ops views the dashboard used to get from a Python backend. Chrome/Edge will ask once, on first load, for permission to access the local network (Private Network Access prompt) — allow it.

```
Browser (this PC)                       server.py (this PC, port 8765)
┌─────────────────────────┐             ┌──────────────────────────┐
│ Game API 127.0.0.1:9875  │◄─ polling ──┤ game-client.js (in browser)│
└─────────────────────────┘             │        app.js (UI)         │
                                         └──────────────┬─────────────┘
                                                         │ layouts / history
                                                         ▼
                                         ┌──────────────────────────┐
                                         │   SQLite (data/<uid>/…)   │
                                         └──────────────────────────┘
```

## Requirements

- The game **Uptime** running, with its local API reachable at `127.0.0.1:9875`.
- Python 3.9+ (standard library only — nothing to install).
- A recent Chromium-based browser (Chrome or Edge) for the Private Network Access prompt.

## Usage

Inside the directory

```
python server.py
```

This starts a local server on port 8765 and automatically opens `http://localhost:8765/telemetry_dashboard.html` in your default browser. Leave the terminal window open while using the dashboard; press `Ctrl+C` to stop it.

Panel layouts and metric/event history are stored locally in `offline/data/` (created on first run) and persist across restarts.

## What's included

| File                       | Purpose                                                                           |
| -------------------------- | --------------------------------------------------------------------------------- |
| `server.py`                | Local HTTP server: serves the dashboard files, persists layouts/history to SQLite |
| `telemetry_dashboard.html` | Dashboard page                                                                    |
| `app.js`                   | UI rendering, panel layout editor                                                 |
| `game-client.js`           | Polls the game API and builds telemetry/save-data/ops views in the browser        |
| `i18n.js`                  | English/German UI translations (switch language from the sidebar)                 |
| `style.css`                | Styling                                                                           |
| `shop_catalog.json`        | Shop catalog data                                                                 |

## Notes

- There's no remote/return channel into the game — command buttons that would send an action back to the game are disabled in the UI, since the game's mod API currently has no endpoints for that.
- Career statistics (`career.cfg`) aren't shown, since that file lives outside what the game's local API exposes.
