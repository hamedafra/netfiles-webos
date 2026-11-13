'use strict';
// Maps the generic "/share/dir/file" path model onto the SMB client.
const SMBClient = require('../../smb/client');

function err(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

class SMBBackend {
  constructor(cfg) {
    this.cfg = cfg;
    this.fixedShare = (cfg.share || '').replace(/^[\\/]+|[\\/]+$/g, '');
    this.client = new SMBClient({
      host: cfg.host,
      port: +cfg.port || 445,
      user: cfg.user,
      password: cfg.password,
      domain: cfg.domain,
    });
  }

  split(p) {
    const segs = String(p || '').split('/').filter(Boolean);
    if (this.fixedShare) return { share: this.fixedShare, rel: segs.join('/') };
    return { share: segs[0] || '', rel: segs.slice(1).join('/') };
  }

  async test() {
    const info = await this.client.connect();
    return { guest: info.guest, dialect: require('../../smb/connection').DIALECT_NAMES[info.dialect], signing: info.signing, encrypted: info.encrypted };
  }

  async list(p) {
    const { share, rel } = this.split(p);
    if (!share) {
      const shares = await this.client.listShares();
      return shares.map((s) => ({ name: s.name, isDirectory: true, isShare: true, hidden: s.hidden, size: 0, mtime: 0, comment: s.remark }));
    }
    return this.client.readdir(share, rel);
  }

  async stat(p) {
    const { share, rel } = this.split(p);
    if (!share) return { isDirectory: true, size: 0, mtime: 0 };
    if (!rel) return { isDirectory: true, size: 0, mtime: 0, isShare: true };
    return this.client.stat(share, rel);
  }

  createReadStream(p, opts) {
    const { share, rel } = this.split(p);
    return this.client.createReadStream(share, rel, opts);
  }

  // Random-access handle: { size, mtime, read(pos, len), close() }.
  openRead(p) {
    const { share, rel } = this.split(p);
    return this.client.openRead(share, rel);
  }

  async readFile(p, max) {
    const { share, rel } = this.split(p);
    const h = await this.client.openRead(share, rel);
    try {
      if (h.size > max) throw err('EFBIG', 'File too large');
      return await h.read(0, h.size);
    } finally {
      await h.close();
    }
  }

  async mkdir(p) {
    const { share, rel } = this.split(p);
    if (!rel) throw err('EPERM', 'Cannot create a share');
    return this.client.mkdir(share, rel);
  }

  async rename(from, to) {
    const a = this.split(from), b = this.split(to);
    if (!a.rel || !b.rel) throw err('EPERM', 'Cannot rename a share');
    if (a.share.toLowerCase() !== b.share.toLowerCase()) throw err('EXDEV', 'Different shares');
    return this.client.rename(a.share, a.rel, b.rel);
  }

  canRename(from, to) {
    const a = this.split(from), b = this.split(to);
    return !!a.rel && !!b.rel && a.share.toLowerCase() === b.share.toLowerCase();
  }

  async remove(p) {
    const { share, rel } = this.split(p);
    if (!rel) throw err('EPERM', 'Cannot delete a share');
    return this.client.remove(share, rel);
  }

  async openWrite(p, overwrite) {
    const { share, rel } = this.split(p);
    if (!rel) throw err('EPERM', 'Invalid path');
    return this.client.openWrite(share, rel, overwrite);
  }

  async space(p) {
    const { share } = this.split(p);
    if (!share) return null;
    return this.client.diskSpace(share);
  }

  close() {
    return this.client.close();
  }
}

module.exports = SMBBackend;
