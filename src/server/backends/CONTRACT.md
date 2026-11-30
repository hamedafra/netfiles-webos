# Backend contract

Every protocol lives in `src/server/backends/<type>.js` and exports one class:
`module.exports = class XBackend { constructor(cfg) {...} }`. The service creates
one instance per saved connection and calls the methods below from many HTTP
requests at once (the TV video player opens several overlapping Range streams).

Runtime: Node.js on the TV: webOS 4.x Node 0.12 (ES5 build, tools/build-legacy.js), webOS 5/6 Node 8.12, webOS 22/23 Node 12, webOS 24/25 Node 16, webOS 26 Node 20. Code is written for Node 8+ and also compiled to ES5 for Node 0.12; src/server/caps.js lists protocols an old Node cannot run.
The code is bundled with esbuild (target node8 syntax lowering), so use
CommonJS `require`, Node built-ins only (`net`, `tls`, `http`, `https`,
`crypto`, `dgram`, `stream`, `events`, `url`), plus `ssh2` for SFTP. No native
modules, no child processes, nothing written to the TV's disk.

## Paths

Generic absolute paths with `/`: `/` is the root of the connection, `/a/b.mkv`
a file. Names are UTF-8 (Persian names must work). The backend maps them to the
protocol (adding `cfg.path`/base folder/bucket as needed).

## Config (`cfg`)

Common fields: `type`, `host`, `port`, `user`, `password`, `path` (base folder,
optional), `name`. Protocol-specific fields are allowed (e.g. `url`, `bucket`,
`region`, `secure`, `privateKey`).

## Methods

| method | returns |
|---|---|
| `async test()` | small info object, e.g. `{ server: 'vsftpd 3.0.5', tls: true }`; must actually log in |
| `async list(path)` | `[{ name, isDirectory, size, mtime, hidden }]` — `mtime` in ms since epoch (0 if unknown), `hidden` true for dot-files |
| `async stat(path)` | `{ isDirectory, size, mtime }`; `/` is always a directory |
| `createReadStream(path, { start, end })` | Node `Readable` of bytes `start..end` **inclusive** (`end` undefined = to EOF); `destroy()` must abort the transfer and free the connection |
| `async readFile(path, max)` | `Buffer`; throw code `EFBIG` if larger than `max` |
| `async mkdir(path)` | |
| `async rename(from, to)` | same-connection rename/move |
| `canRename(from, to)` | boolean, whether `rename` works for this pair (used to make moves cheap) |
| `async remove(path)` | files and folders; folders recursively |
| `async openWrite(path, overwrite, size)` | `{ chunkSize(), async write(offset, buf), async close() }`; `write` is called with increasing, contiguous offsets; `size` is the total length when known (S3/WebDAV need it); `overwrite=false` must not clobber an existing file (throw `EEXIST`) |
| `async space(path)` | `{ total, free }` or `null` if unknown |
| `async close()` | drop idle connections; the instance may be used again later (reconnect on demand) |

Read-only protocols (DLNA) throw code `EROFS` from the write methods.

## Errors

Throw `Error` objects with `.code` set to one of: `ENOENT`, `EACCES`, `EAUTH`
(wrong user/password), `EEXIST`, `ENOTEMPTY`, `ETIMEDOUT`, `ECONNREFUSED`,
`EHOSTUNREACH`, `ENOTFOUND`, `ECONNRESET`, `EROFS`, `EFBIG`, `EIO` (anything else).
Network errors from Node (`err.code`) can pass through as they are.

## Connections

Reconnect transparently when an idle connection was dropped by the server.
Keep a small pool when the protocol allows only one transfer per connection
(FTP): concurrent `createReadStream` calls must not block each other.
Close idle connections after ~2 minutes.

## Testing

`node test/backend-contract.js '<cfg json>' [--readonly]` runs the shared
checks against a live server. Every backend must pass it.

## Cloud backends (onedrive, dropbox, gdrive, mega)

Constructor signature: `new Backend(cfg, hooks)`. `hooks.onConfig(cfg)` must be
called whenever stored credentials change (new access/refresh token), with the
full updated cfg; the app saves it. OAuth cfg fields: `accessToken`,
`refreshToken`, `expiresAt` (ms), `account` (email/name for display).

Use `src/server/cloud/oauth.js` `TokenManager` (refresh + 401 retry) and
`src/server/cloud/http.js` `request()` for HTTPS. Client IDs come from
`src/server/cloud/keys.js` (empty until the user registers apps). For tests
against a mock server, allow test-only cfg overrides of the API base URLs
(e.g. `cfg.apiBase`, `cfg.contentBase`) and give a valid `accessToken` with a
far `expiresAt` so no refresh is needed (or point `oauth.PROVIDERS[p].token`
and `keys[p].clientId` at the mock inside the test script).

Cloud names are case-insensitive on some services (OneDrive, Dropbox): keep
the server's casing in listings. Google Drive allows duplicate names in one
folder: make listed names unique (" (2)") and resolve paths with the same rule.
