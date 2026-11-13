'use strict';
// Random-access reads on any backend: { size, mtime, read(pos, len), close() }.
// Backends with openRead(path) (SMB, local) keep one handle open; the others
// fall back to a ranged read stream per call.

function collect(rs) {
  return new Promise((resolve, reject) => {
    const parts = [];
    rs.on('data', (d) => parts.push(d));
    rs.on('end', () => resolve(Buffer.concat(parts)));
    rs.on('error', reject);
  });
}

async function openReader(be, p) {
  if (typeof be.openRead === 'function') {
    const h = await be.openRead(p);
    return {
      size: h.size,
      mtime: h.mtime || 0,
      read(pos, len) {
        len = Math.min(len, h.size - pos);
        return len > 0 ? h.read(pos, len) : Promise.resolve(Buffer.alloc(0));
      },
      close() { return Promise.resolve(h.close()).catch(() => {}); },
    };
  }
  const st = await be.stat(p);
  return {
    size: st.size,
    mtime: st.mtime || 0,
    read(pos, len) {
      len = Math.min(len, st.size - pos);
      if (len <= 0) return Promise.resolve(Buffer.alloc(0));
      return collect(be.createReadStream(p, { start: pos, end: pos + len - 1 }));
    },
    close() { return Promise.resolve(); },
  };
}

module.exports = { openReader };
