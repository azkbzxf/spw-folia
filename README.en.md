<p align="center">
  <img src="docs/images/spw-folia-logo.svg" width="160" height="160" alt="spw-folia icon">
</p>

<h1 align="center">spw-folia</h1>

<p align="center">
  Bring <a href="https://github.com/chthollyphile/folia-major">Folia</a>'s lyric visualizer into <a href="https://github.com/Moriafly/SPW">Salt Player for Windows (SPW)</a>.
</p>

<p align="center"><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=3825012802"><img src="docs/badges/workshop.svg" alt="Steam Workshop"></a> <a href="https://github.com/azkbzxf/spw-folia/releases/tag/v0.7.0"><img src="docs/badges/release.svg" alt="v0.7.0 preview"></a> <img src="docs/badges/spw-121.svg" alt="SPW 1.21.0"> <img src="docs/badges/windows-x64.svg" alt="Windows 10/11 x64"> <a href="https://github.com/chthollyphile/folia-major"><img src="docs/badges/folia.svg" alt="Folia 0.8.6"></a> <a href="#screenshots"><img src="docs/badges/styles.svg" alt="20 lyric styles"></a> <a href="docs/mods.md"><img src="docs/badges/mods.svg" alt="Mods (beta)"></a> <a href="#documentation-and-help"><img src="docs/badges/guide.svg" alt="Documentation"></a> <a href="https://github.com/azkbzxf/spw-folia/issues"><img src="docs/badges/issues.svg" alt="Issues"></a> <a href="LICENSE"><img src="docs/badges/agpl.svg" alt="AGPL-3.0"></a></p>

<p align="center"><sub><a href="README.md">中文</a> | <strong>English</strong></sub></p>

Open the plugin, play a song, and Folia takes over the screen in a borderless fullscreen window: 20 lyric styles render the current SPW track character by character, with a live-preview settings page, transparent desktop overlay, global shortcuts, and community lyric animations from the mod market that update themselves automatically.

## Features

### 20 lyric styles, rendered live

- A complete embedded build of Folia's production visualizer (v0.8.6) with all 20 original styles, in upstream `order` (the same order as Folia's shelf): tune, sonnet, tempera, lumiere, hanabi, machi, nebbia, miro, metaphor, classic, cadenza, partita, fume, tilt, claddagh, monet, pendolo, cappella, diorama, and still.
- Transitions, glow, per-character timing and animated backgrounds come from Folia's own renderer. Theme, background and accent colours derive from the current track's cover and change with every song.
- Check any styles to build a random pool: each song gets a different one with no back-to-back repeats, and the dice button on the playback bar rerolls on the spot.
- The **Global rendering** group sets the lyric canvas resolution (`0.5×`–`2×`) and anti-aliasing for every style that follows it; a single style can still override both in its own **Rendering** group.

### Synchronized lyrics and playback control

- Per-character lyrics, translation subtitles, play / pause / seek / speed all follow SPW, and the visuals react to the music. Long intros or gaps over 3 seconds show the same **interlude countdown dots** as upstream Folia (six dots lit one by one on the interlude's own timeline).
- A bottom playback bar gives you play / pause, previous / next, drag-to-seek, shuffle / repeat and a queue panel you can click to jump around.
- You can also **click the picture itself**: the middle pauses, the left and right thirds step through the queue. That layer never gets in the picture's own way — 「町景」 still rotates when you drag it, zooms with the wheel and pans on right-drag, so a drag stays a drag and a click stays a click.
- The fullscreen buttons fade out after **5 seconds** without mouse or keyboard input (the settings gear at top right, close at top left, player settings at bottom right and the mod-market entry); moving the mouse or pressing any key brings them back.

### Settings that show exactly what you get

- The "Lyric style" window shows the player page itself on the left (real song, real lyrics, real background), so every slider reflects live.
- Import font packs (`.ttf` / `.otf` / `.woff` / `.woff2`, up to 50 MB each) or pick from system fonts; weight, size, overall opacity, subtitle style and background, upcoming-lyric blur and more are adjustable.
- **Text colour** has its own light / dark / follow-system choice, plus a separate one for the transparent window (both default to follow-system, i.e. unchanged behaviour).
- Your last chosen lyric style (including mod styles) is remembered; style thumbnails are cached on disk after the first draw, and weaker machines can turn off preview animation in **Config → Player page → 歌词样式预览动画**.
- Settings live in SPW's plugin data directory.

### Desktop overlay and shortcuts

- Turn on **transparent playback page** from the button panel at the bottom right of the player page: the window becomes genuinely transparent and leaves only lyrics and effects over the desktop or other windows, ideal for streaming or OBS overlays. **Mouse passthrough** on the row below lets you keep working while the lyrics stay on screen.
- **Keep screen awake** (Mods → Config → Player page, on by default) blocks the screensaver and display sleep while the player page is open; turn it off to go back to the system's own power policy.
- SPW's **Shortcut manager** offers re-bindable actions: open / close Folia (default **Ctrl+Alt+F**), `Toggle transparent playback page` (default **Ctrl+Alt+G**) and `Toggle transparent playback page + mouse passthrough` (default **Ctrl+Alt+Shift+G**). **Ctrl+Alt+B** restores opacity from the transparent state.
- More than one way in: the mini player's **More → Folia**, right-clicking the tray icon after minimising, the **Folia mode** button in the main window's top bar (a blocky F next to SPW-Lyrics' top-bar entry), or the shortcut. The top-bar button can be switched off under **Config → Player page → Top-bar "Folia mode" entry**; the change applies instantly and leaves every other entry working. Multi-monitor aware; **Alt + left-click** drags the window across screens; **ESC** closes settings first and the window when no panel is open.

### Mods (Beta)

- Install mods from the Folium market: open **Mods → Mod market** in SPW's plugin configuration, use the left end of the bottom-right pill on the player page, or import a mod zip manually.
- Supported extension points: **lyric animations** join the lyric-style shelf next to the 20 built-in styles (with schema-driven parameters and random-pool support), and **progress-bar buttons** appear on the playback bar. Other extension points (full-page mod settings cards, persistent storage, etc.) are not supported yet.
- Market installs download the zip and verify the SHA-256 published by the market; a mismatch is discarded without touching disk. **Mods installed from the market update themselves automatically** when the catalog lists a newer compatible version (same SHA-256 check, atomic replacement, and your enabled / disabled choice is kept); if the new version's declared Folia range rejects the embedded version, the row only shows an update badge and a manual update button instead of replacing silently. A failed automatic update is reported and not retried in a loop, and can still be retried by hand in the market. Mods are third-party code and their signatures are shown but not verified by the plugin — only install from sources you trust.

### Diagnostics, privacy and reliability

- **Mods → Config → Support & feedback → Report a problem** (or the life-buoy button at the top right of the player page) checks the runtime environment item by item and names whatever is missing; when everything is present it opens a pre-filled feedback page with environment info and logs and selects the log file in Explorer. See [troubleshooting](docs/runtime-requirements.md).
- The plugin runs no HTTP server and makes no background request; it reads playback state, the current track, lyrics and cover art, never writing to your music library. **The only network requests come from the beta mod system** (reading the market's `catalog.json` when you open the market, and downloading the zip of the mod you pick or the automatic update of an installed mod). See [Mods](docs/mods.md).

## Screenshots

<p align="center">
  <img src="docs/images/fullscreen-chrome.jpg" width="49%" alt="Fullscreen player page with the settings gear at top right">
  <img src="docs/images/settings-ui.jpg" width="49%" alt="Lyric style settings: the real player page on the left">
</p>
<p align="center">
  <img src="docs/images/transparent-background.jpg" width="49%" alt="Transparent playback page: lyrics over the desktop">
  <img src="docs/images/style-grid.png" width="49%" alt="All 20 lyric styles">
</p>
<div align="center"><sub>Fullscreen player page · Lyric style settings · Transparent background · 20 lyric styles</sub></div>

## Installation and usage

Current **preview v0.7.0** (a GitHub Pre-release; the Latest stable release is still v0.6.3), embedding Folia 0.8.6. Supports **SPW 1.19.0+** (v0.6.3 was verified on SPW 1.21.0; earlier 1.19.0 / 1.19.2 / 1.19.3 were also verified). Windows 10/11 x64 only; requires the WebView2 Runtime and .NET Framework 4.8. See [runtime requirements and troubleshooting](docs/runtime-requirements.md).

1. Subscribe on [Steam Workshop](https://steamcommunity.com/sharedfiles/filedetails/?id=3825012802), or download the latest `.spmod` from [GitHub Releases](https://github.com/azkbzxf/spw-folia/releases/latest), then import and enable it in SPW under **Settings → Plugins / Workshop → Import plugin**.
2. Grant **Class transform** (`class-transform`, needed for the menu and top-bar entries), **Library read** (`library-read`) and **Key bindings** (`key-bindings`, needed for shortcuts). Missing permissions can be granted in the plugin permissions page followed by a restart of SPW.
3. **Restart SPW** when the plugin manager asks.
4. Play a song and open Folia from the mini player's **More → Folia**, the **Folia mode** button in the main window's top bar, the tray right-click menu after minimising, or **Ctrl+Alt+F**.

The first run opens the "Lyric style" settings window directly; afterwards your last panel state is remembered. The gear at top right opens settings; **ESC** closes the settings panel first, then the window.

To float lyrics over the desktop: open the button panel at the bottom right of the player page and turn on **transparent playback page**; turn on **mouse passthrough** as well to keep working, and press **Ctrl+Alt+B** to go back to opaque. After 5 seconds without mouse or keyboard input the fullscreen buttons fade out; in transparent / passthrough mode they stay pinned as an escape hatch.

> Only download versions that are still present on [Releases](https://github.com/azkbzxf/spw-folia/releases). v0.4.7–v0.4.12 were local builds only and never released; v0.4.13 was withdrawn after release because of a serious defect and replaced by the v0.4.14 fix.

**[Runtime requirements and troubleshooting](docs/runtime-requirements.md)** · **[Mods (Beta)](docs/mods.md)** · **[Release notes](https://github.com/azkbzxf/spw-folia/releases)**

## Lyric styles

- **20 built in** (same order as upstream's shelf): tune · sonnet · tempera · lumiere · hanabi · machi · nebbia · miro · metaphor · classic · cadenza · partita · fume · tilt · claddagh · monet · pendolo · cappella · diorama · still.
- **Interlude countdown dots**: an intro longer than 3 seconds, or a gap over 3 seconds between two lines, gets the `......` interlude line produced by upstream `attachInterludes` — six dots lit one by one at even intervals across the interlude, exactly like Folia itself.
- **Random pool**: pick any styles to form a pool; each song draws one without repeating the previous, and an empty pool explicitly shows "not selected" instead of silently switching the shuffle off.
- **Mod styles**: lyric animations installed from the Folium market appear in the last shelf group, can join the random pool, and expose the parameters declared in their schema.
- **Known limits**: Folia's smart beat-reactive effects are not included (the OBS interface exposes no beat events; with smart beat off every style matches Folia). **Global rendering** only applies to styles that render by pixel density; classic / partita / tilt / claddagh / cappella / still are pure DOM/CSS and do not change with it. Mod styles do not support the transparent window yet. See [docs/known-inert-settings.md](docs/known-inert-settings.md) for which settings take effect.

## Desktop overlay and shortcuts

- **Transparent background**: the window is colour-keyed transparent, leaving only lyrics and effects; ideal for streaming or OBS overlays. **Mouse passthrough** lets clicks reach the desktop so you can keep using other windows while the lyrics stay visible.
- **Keep screen awake**: blocks the screensaver and display sleep while the player page is open (on by default); turn it off to restore the system policy.
- **Shortcuts**: rebind them in SPW's Shortcut manager — open / close Folia (default **Ctrl+Alt+F**), `Toggle transparent playback page` (default **Ctrl+Alt+G**), `Toggle transparent playback page + mouse passthrough` (default **Ctrl+Alt+Shift+G**); **Ctrl+Alt+B** restores opacity from the transparent state.
- **Windows and entry points**: open from the mini player's **More → Folia**, the tray menu, the **Folia mode** button in the main window's top bar, or the shortcut. Multi-monitor aware; **Alt + left-click** drags the window across screens. Fullscreen buttons auto-hide after 5 seconds idle and stay pinned in transparent / passthrough mode. See [transparent window mechanics](docs/live-transparency.md) for the full escape-hatch list.

## Mods (Beta)

Install community and official mods from the [Folium market](https://folium-compound.cielaniska.top/) to extend this plugin. **Beta: mods are third-party code; their behaviour and stability are the mod authors' responsibility.**

- Supported: `visualizers` (lyric animation styles, usable in the random pool with schema-driven settings) and `progressButtons` (progress-bar buttons on the playback bar). Full-page mod settings cards, background types and Node-only entry points are not supported.
- Install routes: **Mods → Mod market** / **Import mod…** in SPW's plugin configuration, or the left end of the bottom-right pill on the player page. The market lists only mods categorised as lyric animations; already installed mods always stay visible.
- Market installs verify the published SHA-256 and discard mismatches; mod signatures are displayed but not verified. Mods run inside the WebView2 page, cannot access the filesystem, and `folium.storage` is unavailable. `folium.playback` / `folium.omni` / `folium.equalizer` need host adapters this plugin does not provide.
- **Automatic updates**: an installed market mod whose catalog entry has a newer version that is compatible (or declares no Folia range) is updated automatically through the same install channel (SHA-256 verification, atomic replacement, enabled / disabled state and user settings kept). Just open the mod market — when the catalog is refreshed the plugin handles the rest. If the new version explicitly rejects the embedded Folia version, or the embedded version cannot be read, the row only marks it as updatable and offers a manual update button. A failure keeps the old version, marks it as failed, offers a manual retry, and is not retried automatically for the same target; the detailed error stays in the plugin log.
- Folia 0.8.6 is embedded. If a mod declares a mismatched Folia version range, the market only shows a "not updated for this version" notice and still lets you install it.

See [Mods](docs/mods.md) for the full support matrix and troubleshooting, and [docs/mod-system.md](docs/mod-system.md) for the implementation contract.

## Documentation and Help

- **User guides**: [Runtime requirements & troubleshooting](docs/runtime-requirements.md) · [Logs & self-check](docs/logging-and-diagnostics.md) · [Which settings take effect](docs/known-inert-settings.md) · [Mods (Beta)](docs/mods.md) · [Transparent window & passthrough](docs/live-transparency.md) · [Folia replication spec](docs/folia-spec/fullscreen-shell.md)
- **Developer guides**: [Architecture](docs/architecture.md) · [Protocol](docs/protocol.md) · [Native host](docs/host-app.md) · [Audio & timeline](docs/audio-timeline.md) · [Settings UI](docs/settings-ui-impl.md) · [Hook targets](docs/hook-target.md) · [Upstream Folia sync](docs/upstream-sync.md) · [Packaging and release](docs/release.md) · [Lessons and rules](docs/lessons.md) · [Obfuscation compliance audit](docs/obfuscation-audit.md)
- **Building it yourself**: toolchain is JDK 25, the Gradle wrapper, Node 24 + pnpm and Windows' bundled `csc.exe` (.NET Framework 4.8); no .NET SDK or Android SDK is needed. See [docs/release.md](docs/release.md) for the pipeline, payload manifest and release checklist.
- **Release notes**: [v0.7.0](docs/release-notes-v0.7.0.md) · [v0.6.3](docs/release-notes-v0.6.3.md) · [v0.6.2](docs/release-notes-v0.6.2.md) · [v0.6.0](docs/release-notes-v0.6.0.md) · [All releases](https://github.com/azkbzxf/spw-folia/releases)
- **Feedback**: [GitHub Issues](https://github.com/azkbzxf/spw-folia/issues) · QQ group **1075038382**. Please include your SPW version, plugin version and reproduction steps.

The plugin only reads playback state, the current track, lyrics and cover art, and never writes to your music library. It runs no HTTP server and makes no background requests; the only network requests come from the beta mod system: reading the market catalog when the market is opened, and downloading the update package of an installed mod automatically (or the one zip you pick when you press install). See [docs/mod-system.md](docs/mod-system.md) and [docs/runtime-requirements.md](docs/runtime-requirements.md).

## Related projects

- [Folia](https://github.com/chthollyphile/folia-major) — the upstream lyric visualizer (AGPL-3.0, by chthollyphile). The visualizer, settings UI and web artefacts all come from Folia (v0.8.6 embedded).
- [Salt Player for Windows](https://github.com/Moriafly/SPW) — the host application and its Workshop plugin API (by Moriafly).
- [SPW-Lyrics](https://github.com/GaBoron/SPW-Lyrics) — automatic lyric matching, lyric editing and word-by-word timing for SPW; this plugin's top-bar entry was implemented after its approach, and both can sit side by side in SPW's top bar.
- [Folium market](https://folium-compound.cielaniska.top/) — the official mod market.
- [spw-island (Dynamic Lyrics Island for SPW)](https://github.com/gaboron/spw-island) — behaviour reference only (GPL-3.0); no code was copied.

## License

This project is licensed under [AGPL-3.0-or-later](LICENSE). It is not affiliated with Folia or Salt Player; this repository contains a derivative work of Folia, distributed in the hope that it is useful but without any warranty. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party licences and notices, and [docs/licensing.md](docs/licensing.md) for source-availability details.
