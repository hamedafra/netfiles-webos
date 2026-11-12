# Backend contract

Every protocol lives in `src/server/backends/<type>.js` and exports one class:
`module.exports = class XBackend { constructor(cfg) {...} }`. The service creates
one instance per saved connection and calls the methods below from many HTTP
requests at once (the TV video player opens several overlapping Range streams).

Runtime: Node.js on the TV (webOS 6+ ships Node 12; webOS 25 ships Node 20).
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
