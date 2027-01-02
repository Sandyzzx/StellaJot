<div align="center">

<img src="./src-tauri/icons/128x128.png" width="76" height="76" alt="StellaJot Icon" />

# StellaJot（星便签）

**Capture effortlessly. Connect intelligently.**

A free, open-source, local-first desktop notes app for everyday capture and AI collaboration.

> [!IMPORTANT]
> This `msstore` branch is the **Microsoft Store (MSIX) release branch**: in-app self-updates are disabled per Store policy and updates are managed by Microsoft Store; application data is stored in the `LocalState` sandbox. The GitHub / AtomGit portable release branch is `main`.

<sub>[简体中文](./README.md) · English</sub>

<br />

[![Release](https://img.shields.io/github/v/release/Sandyzzx/StellaJot?style=flat-square&color=5B55D6&label=Latest)](https://github.com/Sandyzzx/StellaJot/releases/latest)
[![Platform](https://img.shields.io/badge/Windows-10%2F11%20x64-261F43?style=flat-square)](#quick-start)
[![Local First](https://img.shields.io/badge/100%25-Local%20%26%20Offline-0F766E?style=flat-square)](#privacy-security-and-data-ownership)
[![Stack](https://img.shields.io/badge/Tauri%202-Rust%20%2B%20React-334155?style=flat-square)](#build-from-source)
[![MCP](https://img.shields.io/badge/MCP-Optional%20AI%20access-6D28D9?style=flat-square)](./docs/MCP.md)
[![License](https://img.shields.io/badge/License-MIT-64748B?style=flat-square)](./LICENSE)

<br />

[Download](#quick-start) &nbsp;·&nbsp; [Screenshots](#screenshots) &nbsp;·&nbsp; [Features](#core-capabilities) &nbsp;·&nbsp; [Privacy & Security](#privacy-security-and-data-ownership) &nbsp;·&nbsp; [Connect AI (MCP)](#connect-your-ai-assistant-mcp-optional) &nbsp;·&nbsp; [Changelog](./CHANGELOG.md)

</div>

---

## Screenshots

<div align="center">

<table>
  <tr>
    <td align="center" valign="top" width="33%">
      <img src="./docs/screenshots/showcase-home-porcelain.png" width="230" alt="StellaJot schedule home · Porcelain default theme" /><br />
      <sub><b>Schedule Home · Porcelain</b><br />Week dots, reminder progress and 5-line folding</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <img src="./docs/screenshots/showcase-reminders-dusk.png" width="230" alt="StellaJot Reminders Center · Dusk theme" /><br />
      <sub><b>Reminders Center · Dusk</b><br />Natural-language capture, repeat rules and snooze</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <img src="./docs/screenshots/showcase-private-vault.png" width="230" alt="Encrypted private vault · Porcelain theme" /><br />
      <sub><b>Isolated Private Vault</b><br />Encrypted thumbnails, annotation and clear-on-leave</sub>
    </td>
  </tr>
</table>

</div>

---

## Core Capabilities

During a busy day you often just want to jot down a sentence, grab a screenshot or set a reminder — without creating files, inventing titles, organizing folders, or uploading everyday moments to the cloud.

<table>
  <tr>
    <td valign="top" width="50%">
      <h4>Dock to the edge, summon anytime</h4>
      Dock to any screen edge and collapse into a slim translucent strip. Press global <code>Alt + Space</code> (customizable) to summon the quick capture window, press Enter to save, and leave the rest to StellaJot: drafts are saved and the window tucks itself away.
    </td>
    <td valign="top" width="50%">
      <h4>Flows by schedule, with recurring reminders</h4>
      A 7-day week strip with activity dots, one-click month calendar, and an “Upcoming 7 Days” overview. Supports daily / weekday / weekly / monthly recurrence, with separate note and task statistics and independent roll-over switches.
    </td>
  </tr>
  <tr>
    <td valign="top" width="50%">
      <h4>Offline OCR and quick annotation</h4>
      Bundled offline OCR (PP-OCRv6 Tiny) makes screenshot text searchable. Double-click any regular or private image to zoom, annotate, redact and erase; redactions irreversibly block raw OCR text from leaving the device.
    </td>
    <td valign="top" width="50%">
      <h4>Stickies and notes united, semantic locally</h4>
      Quick captures live in Stickies, while long-form knowledge lives in Notes (<code>All Notes / # Tags / ✦ Topics</code>). The bundled Chinese semantic model (BGE-small-zh-v1.5 INT8) resurfaces related fragments, with bidirectional source links, batch tag management and manual drag sorting.
    </td>
  </tr>
  <tr>
    <td valign="top" width="50%">
      <h4>Truly isolated encrypted private vault</h4>
      Argon2id + AES-256-GCM independently encrypts private text and image attachments, with a recovery key, encrypted image annotation and a separate trash bin. Locked quick capture supports seal-to-vault with an X25519 public key without unlocking, while viewing and search always require unlocking.
    </td>
    <td valign="top" width="50%">
      <h4>Lightweight resident app, portable updates</h4>
      Windows are created on demand; OCR and semantic models release memory after 90 seconds idle. Single-file ZIP backups and full Markdown exports let you choose the destination folder, and in-app updates verify Ed25519 signatures from GitHub Releases without touching personal data.
    </td>
  </tr>
  <tr>
    <td valign="top" width="50%">
      <h4>Offline voice input and transcription</h4>
      Built-in SenseVoice-Small INT8 + sherpa-onnx supports up to 120 minutes of streaming recording and 128 MiB local audio import, including microphone + system audio capture. Everything is transcribed locally and never uploaded.
    </td>
    <td valign="top" width="50%">
      <h4>Reminders Center and wide workspace</h4>
      A unified Reminders Center supports natural-language reminder creation, repeat rules, a 10-minute quick snooze and persistent urgent reminders. The main panel expands to a 1280 px wide workspace with a 62 px navigation rail and dual-pane layout; Porcelain is the default theme.
    </td>
  </tr>
  <tr>
    <td valign="top" width="50%">
      <h4>Thoughtful screenshot and viewer details</h4>
      StellaJot hides its own windows while capturing a screenshot (can be turned off in Settings) and restores them afterwards. The image viewer supports copying the image, drag-resizing and scrolling OCR text as the dialog grows.
    </td>
    <td valign="top" width="50%">
      <h4>Restrained desktop interaction</h4>
      Edge docking, a global hotkey quick-capture window and passphrase-free sealed writes to the private vault. Drafts save on leave; the UI switches instantly between Simplified Chinese and English, with no account, no telemetry and no cloud dependency.
    </td>
  </tr>
</table>

---

## Quick Start

### 1. Download and run (Windows 10 / 11 x64 portable)

1. Go to **[GitHub Releases](https://github.com/Sandyzzx/StellaJot/releases/latest)** and download the latest `StellaJot-v*-Windows-x64.zip`.
2. Extract to a user-writable folder (for example `D:\Apps\StellaJot\`) and keep the `stellajot.exe`, `ocr/`, `memory-pack/`, `voice-pack/` and `version.json` layout intact.
3. Double-click `stellajot.exe` — **no installer, no registration, no network setup required**.

> [!TIP]
> **Lossless upgrades**: use **Settings → Data → Check for updates** to install signed in-app updates with Ed25519 verification. Alternatively, fully quit the old version from the tray, overwrite the program files with the new package, and **keep your existing `data/` folder**.

> [!NOTE]
> **China mirror**: if GitHub is slow to reach, download the same packages and signed update manifest from the **[AtomGit mirror](https://atomgit.com/Sandyzzx/StellaJot/releases)**.

> [!NOTE]
> **Microsoft Store MSIX**: Store-compliant `StellaJot-v*-Windows-x64.msix`, Partner Center `*.msixupload` packages and separate checksums are built from the dedicated `msstore` branch; `main` releases are for the GitHub / AtomGit portable edition only.

### 2. Everyday shortcuts

| What you want | How to do it |
| --- | --- |
| Capture anytime | Press `Alt + Space` to open the quick capture window (customizable in Settings), or right-click the tray icon → “New Note” |
| Save / newline / hide | `Enter` saves, `Shift + Enter` or `Ctrl + Enter` inserts a newline, `Esc` hides and keeps the draft |
| Checklists and links | Start a line with `[] ` to create a checklist item; `Ctrl + Click` or right-click a URL to open/copy it |
| Screenshot OCR and annotation | Use “Screenshot” in the toolbar or tray to select a region; **double-click** any regular or private image to zoom and annotate |
| Sealed private capture | Press `Alt + Space` and click the lock icon to encrypt directly into the private vault (viewing/editing still requires unlocking in Private) |
| Tags and notes | Type `#tag` followed by a space to create a structured tag; manage, rename and batch-delete tags in Notes → # Tags, or convert stickies into formal notes |
| Manual drag sorting | Hover the left edge of an open sticky or formal note and drag to reorder (single-step undo supported) |
| Pinned minimal sticky | Use the `⋯` menu on a sticky to open a standalone window, pinned as a minimal sticker or as a 640 px centered long-form note |
| Screenshots and viewer | Screenshots hide StellaJot windows by default (toggle in Settings); the image viewer supports copy image, drag resize and scrolling OCR text |
| Export and backup | “Export Today” on the home screen exports the day's Markdown; Settings → Data provides full Markdown export and single-file ZIP backup, both opening a folder picker |

---

## Privacy, Security and Data Ownership

> [!NOTE]
> **100% local-first, zero cloud dependency**: all notes, tasks, screenshots and indexes stay in the local `data/` folder. No account, no telemetry, no cloud sync. Automatic update checks are off by default and only run when you ask.

- **Isolated private vault**: private text, drafts, encrypted images and trash live separately and never enter normal search, OCR, semantic vectors, public exports or any MCP surface. Leaving the vault clears the DOM; docking, hiding, screen lock, exit and idle timeout immediately zero memory keys and destroy encrypted preview windows.
- **Sealed writes while locked**: quick capture uses X25519 + SHA-256 + AES-256-GCM with only a public key stored on device to seal new private notes without unlocking the session or revealing any existing private records.
- **Data you can take with you**: daily single-file ZIP backups (with encrypted attachment integrity verification and cross-machine restore) plus full Markdown + original image export.

---

## Connect your AI assistant (MCP, optional)

StellaJot does not ship with a cloud chatbot, but it exposes a standard **local MCP** server so regular notes can be connected to **Claude Desktop, Cursor, Codex, T3 Code** and other local AI assistants on demand:

- **Off by default**, with separate read and write controls;
- Per-client authorization, permission editing, token rotation and instant revocation;
- **The private vault, unsent drafts, trash and redacted screenshot OCR are never exposed to MCP**.

👉 Full setup steps, client management and tool list: **[Local MCP Guide](./docs/MCP.md)** (Chinese; configuration examples are copy-paste ready).

---

## Build from Source

<details>
<summary>Environment requirements, build commands and project layout (developers)</summary>

### Requirements (Windows 10 / 11 x64)

- **Rust** 1.88+ (MSVC toolchain)
- **Node.js** 20+ and **pnpm** 10
- **.NET SDK** 10 (offline OCR worker)
- **WebView2 Runtime** (included with Windows 11)

### Local development and verification

```powershell
# 1. Install frontend dependencies
pnpm.cmd install --frozen-lockfile

# 2. Publish the offline OCR worker and verify models
dotnet publish ocr-worker/src/StellaJot.OcrWorker/StellaJot.OcrWorker.csproj -c Release -r win-x64 --self-contained true -o ocr-worker/publish/win-x64
powershell -ExecutionPolicy Bypass -File scripts\prepare-release-ocr.ps1

# 3. Prepare and verify the local semantic model
powershell -ExecutionPolicy Bypass -File scripts\prepare-release-memory.ps1

# 4. Start the desktop app in development
pnpm.cmd run tauri dev
```

```powershell
# Full 5-gate verification (.NET + frontend + Rust 0 warnings + IPC contract + baseline/model integrity)
powershell -ExecutionPolicy Bypass -File scripts\verify-all.ps1

# Generate real-render visual acceptance screenshots (outputs to tmp/ui-verify/)
node scripts/capture-ui.mjs

# Package a Windows x64 portable build (full bundle + slim core bundle)
powershell -ExecutionPolicy Bypass -File scripts\package-portable.ps1
```

### Project layout

```text
StellaJot/
├─ crates/
│  └─ stellajot-core/   Cross-platform pure-Rust domain core (SQLite schema, vault, schedule, semantic search, MCP, ZIP backup)
├─ src/                 React 19 + TypeScript UI (shared by Windows / HarmonyOS)
├─ src-tauri/           Windows Tauri 2 shell (windows, tray, capture, hotkeys, updater, IPC bridge)
├─ ocr-worker/          .NET 10 offline OCR sidecar (Windows)
├─ ohos-app/            HarmonyOS NEXT native shell experiment (ArkTS + ArkWeb + N-API)
├─ scripts/             Resource preparation, release gates, visual capture and portable packaging
└─ docs/                Docs index (docs/README.md), MCP guide, product and design docs
```

</details>

---

## Documentation & License

- [Docs index](./docs/README.md) · [Local MCP guide](./docs/MCP.md) · [Product design guide](./docs/StellaJot-product-design.md) · [Privacy policy](./PRIVACY.md) · [Changelog](./CHANGELOG.md)
- Released under the [MIT License](./LICENSE). Issues and Pull Requests are welcome — if StellaJot helps you, a Star ⭐ is appreciated.

<div align="center">

<br />

<sub>Made with care by <a href="https://github.com/Sandyzzx"><b>Sandyzzx</b></a> · <i>For my Stella</i></sub>

</div>
