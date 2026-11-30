<div align="center">

<img src="app/icon512.png" width="112" alt="Netfiles icon">

# Netfiles

**Open-source network file manager for LG webOS TVs**

Browse, play and manage the files on your NAS, computers and cloud storage — straight from the TV remote.<br>
Everything is streamed over the network; nothing is copied to the TV.

[![License: MIT](https://img.shields.io/badge/license-MIT-3fb6a8)](LICENSE)
[![Platform: LG webOS](https://img.shields.io/badge/platform-LG%20webOS-a50034)](#installation)
[![Root: not required](https://img.shields.io/badge/root-not%20required-success)](#installation)
[![Languages: 18](https://img.shields.io/badge/languages-18-blue)](#languages)
[![Release](https://img.shields.io/github/v/release/hamedafra/netfiles-webos?color=orange)](https://github.com/hamedafra/netfiles-webos/releases/latest)

[English](README.md) · [فارسی](README.fa.md)

<img src="docs/screenshots/05-player.jpg" alt="Playing Big Buck Bunny with subtitles" width="100%">

</div>

## Contents

- [Features](#features)
- [Supported servers](#supported-servers)
- [Screenshots](#screenshots)
- [Installation](#installation)
- [Using the remote](#using-the-remote)
- [Cloud services](#cloud-services)
- [Building from source](#building-from-source)
- [How it works](#how-it-works)
- [Limitations](#limitations)
- [Credits](#credits)

## Features

**Servers and network**
- 12 kinds of servers: SMB, FTP, FTPS, SFTP, WebDAV, Nextcloud/ownCloud, S3, DLNA, Google Drive, OneDrive, Dropbox and MEGA ([details](#supported-servers))
- Finds SMB computers and DLNA media servers on the home network by itself
- Works on **non-rooted TVs** (Developer Mode): everything is plain JavaScript, no native binaries
- Saved servers, guest/anonymous login, automatic reconnect
- **Wake-on-LAN**: a sleeping PC or NAS is woken with a magic packet when it does not answer (the MAC address is filled in automatically after the first connection)

**Files**
- List and grid views, image thumbnails, sort by name / date / size / type, folders first
- Search in **This Folder**, **Sub Folders** or **All Folders** (the folder and everything below it) — results appear while searching
- Copy and move between any two servers (even SMB → Google Drive), rename, delete, new folder, new file, go to folder
- Compress files and folders to ZIP and extract ZIP archives, right on the server (ZIP64, so files over 4 GB work too)
- **Multi-select** (green button): copy, move, delete, zip or mark watched many files at once — the actions sit in the top bar while files are ticked
- Background transfers with progress, and a **Transfers** panel to follow or cancel them
- Text viewer for `.txt`, `.srt`, `.nfo`, `.log` and similar files

**Video and music**
- Plays on the TV's own hardware media player, with **seeking** over the network (HTTP Range streaming)
- Owlfiles-style control bar: speed, subtitles, audio track, previous / −15 s / play / +15 s / next, playlist, repeat
- Repeat off / all / one / shuffle; next and previous follow the folder's **current sort order** — or the search results when played from a search
- Subtitles from `.srt`, `.vtt`, `.ass` / `.ssa` next to the video, picked automatically; size, background and delay adjustable; old Persian/Arabic **Windows-1256** subtitle files are decoded correctly
- **Subtitles inside the file**: text (SRT/ASS/WebVTT) and Blu-ray image subtitles (**PGS**) in MKV, and text subtitles in MP4 — read straight from the file's index, so even a 90 GB remux shows them in a moment
- **Surround sound the TV can't play**: some surround audio formats are dropped by LG TVs (the film plays silently). Netfiles converts those tracks in MKV files to **AC-3 5.1** while streaming, automatically — nothing is copied or saved, the video is untouched, and seeking still works
- Resumes where you stopped (ask / always / never); videos are marked as **watched** when they end (or by hand), and started ones show a progress bar
- **Subtitle language** setting (automatic, none, or a language) and automatic **forced subtitles**

**Photos**
- Full-screen viewer and slideshow
- Zoom to fit, fill screen, actual size (100 %), step zoom up to 800 %
- Pan with the arrow keys while zoomed; optional zoom with **CH +/−**

**Interface**
- Designed for the remote: arrow keys, OK, BACK, colour buttons; works with the Magic Remote pointer and wheel too
- On-screen keyboard only opens when you press OK on a field
- [18 languages](#languages), including right-to-left Persian and Arabic, with Persian (Jalali) dates and digits
- Settings for hidden files, delete confirmation, last folder, network search, playback, subtitles, photos and more

**Privacy**
- No account, no telemetry, no ads
- The app talks to your servers directly; passwords and tokens stay on the TV and are stored **encrypted** (AES-256-GCM, with a key tied to that TV)
- The local service listens on `127.0.0.1` only (a phone sign-in page is opened on the LAN only while you sign in to Google Drive or Dropbox)
- Full [privacy policy](PRIVACY.md)

## Supported servers

| Type | Typical servers | Notes |
|---|---|---|
| **SMB** 2.0.2 – 3.1.1 | Windows, macOS, Samba/Linux, Synology, QNAP, routers | NTLMv2, signing, encryption, share list, guest login |
| **FTP / FTPS** | NAS boxes, FileZilla Server, vsftpd, ProFTPD | Explicit and implicit TLS, MLSD/LIST, passive mode |
| **SFTP** | Any SSH server (Linux, Raspberry Pi, NAS) | Password and keyboard-interactive login |
| **WebDAV** | Synology, QNAP, Apache, IIS, Nginx | Basic and Digest authentication |
| **Nextcloud / ownCloud** | Nextcloud, ownCloud | WebDAV with the right address filled in for you |
| **S3** | Amazon S3, MinIO, Wasabi, Backblaze B2, Cloudflare R2 | Signature V4, multipart uploads, bucket list |
| **DLNA / UPnP** | Plex, Jellyfin, Emby, MiniDLNA, Serviio, NAS media servers | Read-only; found automatically |
| **Google Drive** | My Drive and *Shared with me* | Google Docs open as PDF |
| **OneDrive** | Personal and business OneDrive | Sign in with a code at microsoft.com/devicelogin |
| **Dropbox** | Personal accounts | Team accounts see the member folder |
| **MEGA** | mega.nz | End-to-end encrypted transfers |

## Screenshots

<table>
<tr>
<td width="50%"><img src="docs/screenshots/01-home.png" alt="Home"><br><sub>Saved servers and devices found on the network</sub></td>
<td width="50%"><img src="docs/screenshots/02-grid.png" alt="Grid view"><br><sub>Grid view</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/04-list.png" alt="List view"><br><sub>List view with sizes and dates</sub></td>
<td><img src="docs/screenshots/03-photos.jpg" alt="Photos"><br><sub>Photo thumbnails</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/05-player.jpg" alt="Video player"><br><sub>Video player with subtitles</sub></td>
<td><img src="docs/screenshots/06-zoom.jpg" alt="Photo zoom"><br><sub>Photo viewer, zoomed in</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/07-search.png" alt="Search"><br><sub>Search in the folder and all its subfolders</sub></td>
<td><img src="docs/screenshots/08-protocols.png" alt="Server types"><br><sub>Adding a server</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/09-cloud.png" alt="Cloud sign-in"><br><sub>Cloud sign-in with your phone</sub></td>
<td><img src="docs/screenshots/10-settings.png" alt="Settings"><br><sub>Settings</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/12-persian.png" alt="Persian interface"><br><sub>Right-to-left Persian interface with Jalali dates</sub></td>
<td><img src="docs/screenshots/13-player-fa.jpg" alt="Persian subtitles"><br><sub>Persian subtitles</sub></td>
</tr>
</table>

<sub>Screenshots use the Blender Foundation open movies <i>Big Buck Bunny</i> and <i>Sintel</i> as demo content (see <a href="#credits">credits</a>).</sub>

## Installation

Download `com.hamedafra.netfiles_<version>_all.ipk` from the [latest release](https://github.com/hamedafra/netfiles-webos/releases/latest).

### Method 1 — Developer Mode (no root needed)

1. Create a free account at [webostv.developer.lge.com](https://webostv.developer.lge.com/).
2. On the TV, install **Developer Mode** from the LG Content Store, sign in, turn **Dev Mode Status** on and let the TV restart.
3. Install the IPK from a computer on the same network with either:
   - [webOS Dev Manager](https://github.com/webosbrew/dev-manager-desktop) — add the TV, then *Apps → Install* and pick the IPK, or
   - LG's command-line tools:
     ```bash
     npm install -g @webos-tools/cli
     ares-setup-device            # add the TV (IP address and passphrase from the Developer Mode app)
     ares-install -d <tv-name> com.hamedafra.netfiles_1.0.0_all.ipk
     ```
4. Open **Netfiles** from the TV's app list.

> Developer Mode sessions expire after a while (the Developer Mode app shows the remaining time). Extend the session in that app or with Dev Manager; when it expires, apps installed this way are removed.

### Method 2 — Rooted TVs (Homebrew Channel)

On a TV rooted with [Homebrew Channel](https://github.com/webosbrew/webos-homebrew-channel), install the same IPK with Dev Manager or `ares-install`. Apps stay installed permanently.

### Requirements

- LG TV with **webOS 4 (2018) or newer**. Developed and tested on webOS 26; the older versions below are supported but have not been tested on real TVs yet — reports are welcome.

  | webOS | Years | What works |
  |---|---|---|
  | 22 – 26 | 2022 – 2026 | Everything |
  | 5, 6 | 2020 – 2021 | Everything except **SFTP** (needs a newer Node.js on the TV) |
  | 4.x | 2018 – 2019 | SMB (incl. signing and encryption), FTP/FTPS, WebDAV/Nextcloud, S3, DLNA, embedded subtitles, surround audio conversion. Not SFTP, MEGA, Google Drive, OneDrive or Dropbox |
  | 1 – 3 | 2014 – 2017 | Not supported (the TV's browser engine and Node.js are too old) |
- Which video and audio formats play depends on the TV's own player (MP4, MKV, TS, H.264, HEVC, AAC, AC-3… on most recent models).

## Using the remote

| Key | In file lists | In the player | In photos |
|---|---|---|---|
| **OK** | Open / play | Pause / play, or press the focused button | Start / stop slideshow |
| **Hold OK** or 🔴 **red** | Options (rename, copy, move, delete, zip, info) | Subtitles | Zoom menu |
| 🟢 **Green** | Select several items | — | Fit → fill → 100 % |
| 🟡 **Yellow** | View & sort | — | — |
| 🔵 **Blue** | Search | — | — |
| **◀ ▶** | Sidebar / move in the grid | Seek (hold to go faster), or move between buttons | Previous / next photo, or pan when zoomed |
| **▲ ▼** | Move | Show controls / progress bar | Pan when zoomed |
| **CH + / CH −** | Page up / down | Next / previous video | Zoom in / out (optional) |
| **BACK** | Parent folder | Hide controls, then close | Leave zoom, then close |

## Cloud services

Google Drive, OneDrive and Dropbox only let registered apps sign in. There are two ways:

- **Built-in keys:** whoever builds Netfiles registers the app once and puts the IDs in [`src/server/cloud/keys.js`](src/server/cloud/keys.js). Step-by-step guide: [docs/cloud-setup.md](docs/cloud-setup.md).
- **Your own key:** choose the service, press **Use my own app key**, scan the QR code and enter the key on your phone — no rebuild needed, and no 100-user limit for Google.

Signing in never involves typing a password on the TV: OneDrive shows a code for microsoft.com/devicelogin; Google Drive and Dropbox show a QR code that opens a sign-in page on your phone. MEGA uses your email and password.

## Building from source

```bash
git clone https://github.com/hamedafra/netfiles-webos.git
cd netfiles-webos
npm install
node tools/build.js            # → com.hamedafra.netfiles_<version>_all.ipk
```

Development on a computer (the UI runs in a normal browser, the service runs on Node.js):

```bash
node tools/build.js --no-ipk && node src/dev.js
# open http://127.0.0.1:7791/app/index.html
```

Tests:

```bash
npm test                                             # unit tests + ZIP + language packs
node test/backend-contract.js '<connection json>'    # any backend against a live server
node test/smb-login.js <host> <user>                 # SMB login diagnostics (hidden password prompt)
node test/mega-login.js                              # MEGA end-to-end test with your account
```

Demo library and screenshots: `tools/demo/make-demo.sh` and `tools/demo/screenshots.js`.

## How it works

```
 ┌───────────── LG TV ─────────────┐
 │  Web app (UI)                   │
 │     │ HTTP on 127.0.0.1         │
 │  JS service (Node.js)  ─────────┼──► SMB · FTP · SFTP · WebDAV · S3 · DLNA
 │     ▲ Range streams             │    Google Drive · OneDrive · Dropbox · MEGA
 │  TV media player (<video>)      │
 └─────────────────────────────────┘
```

- The **web app** (`app/`) is the interface. It talks to the **JS service** (`src/`) through a small HTTP API on `127.0.0.1`, protected by a random token.
- The service implements every protocol in JavaScript — including a complete **SMB 2/3 client** with NTLMv2, signing and encryption (`src/smb/`) — so it runs inside the sandbox of a non-rooted TV.
- Files are read in parallel chunks and served to the TV's own media player as HTTP Range streams, so seeking in a 50 GB movie on a NAS is instant and nothing is written to the TV.
- Each protocol is a backend with the same small interface ([`src/server/backends/CONTRACT.md`](src/server/backends/CONTRACT.md)) and passes the same shared test.
- **Surround audio conversion** (`src/server/media/`): a JavaScript port of FFmpeg's DCA (Coherent Acoustics) core decoder (bit-exact with FFmpeg's fixed-point output) and AC-3 encoder. While such an MKV streams to the TV, each audio block is decoded and its sound re-encoded as AC-3 inside the same bytes; empty space becomes Void elements, so every element keeps its size and position and Range requests stay valid. Lossless extensions are skipped (the TV could not play them anyway); the core is converted to 5.1 at 448–640 kbps.
- **ZIP** (`src/server/zip.js`): archives are written in one pass straight to the server (data descriptors, ZIP64 when needed) and read from the end of the file with Range reads, so the TV never holds a whole archive. Video, music, pictures and other already-compressed files are stored as they are, everything else is deflated.
- **Embedded subtitles**: the MKV Cues index (or the MP4 sample table) gives the exact position of every subtitle line, so the service reads only those few kilobytes. PGS images are decoded and drawn on a canvas over the video.

## Limitations

- **DLNA** is read-only (that is how DLNA works).
- **NFS** is not supported: most NFS servers only accept privileged ports, which apps on a non-rooted TV cannot use.
- **MEGA** accounts with two-step login are not supported yet.
- **Google Drive** with the built-in key is limited by Google to 100 users unless the app is verified; use your own key to avoid this.
- Playback is done by the TV's player, so codecs the TV does not support cannot be played. The surround audio conversion above is the exception (MKV files only; MP4 and TS are not converted yet).
- Embedded subtitles in files without an index are read only for files up to 4 GB; DVD (VobSub) image subtitles are not supported.
- **ZIP**: password-protected archives and compression methods other than Deflate (e.g. LZMA, BZip2) cannot be extracted; 7z and RAR are not supported.

## Languages

English, فارسی, العربية, Deutsch, Español, Français, हिन्दी, Bahasa Indonesia, Italiano, 日本語, 한국어, မြန်မာ, Português, Русский, ไทย, Türkçe, Tiếng Việt, 简体中文.

Translations live in [`app/src/lang/`](app/src/lang); `node tools/check-lang.js` checks that a language file is complete. Corrections are welcome.

## Credits

- Demo content in the screenshots: *Big Buck Bunny* (2008) and *Sintel* (2010) © Blender Foundation — [peach.blender.org](https://peach.blender.org/), [durian.blender.org](https://durian.blender.org/) — licensed under [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/). Other titles in the demo library are names of Blender open movies with empty placeholder files.
- [Vazirmatn](https://github.com/rastikerdar/vazirmatn) font by Saber Rastikerdar (SIL Open Font License).
- The DCA decoder and AC-3 encoder in `src/server/media/` (`dca.js`, `dca-tables.js`, `ac3enc.js`) are ports of [FFmpeg](https://ffmpeg.org/) code and are licensed under the [LGPL 2.1 or later](LICENSE.LGPL).
- [ssh2](https://github.com/mscdex/ssh2) (MIT), [megajs](https://github.com/qgustavor/mega) (MIT), [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT), [esbuild](https://esbuild.github.io/) (MIT), [@webos-tools/cli](https://github.com/webos-tools/cli) (Apache-2.0).

Netfiles is not affiliated with LG Electronics or with any of the services it connects to. All trademarks belong to their owners.

## License

[MIT](LICENSE) © 2026 Hamed Afra, except the FFmpeg-derived files listed under Credits, which are [LGPL-2.1-or-later](LICENSE.LGPL).
