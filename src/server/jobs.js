'use strict';
// Background copy/move jobs between any two connections. Data streams
// through the TV; nothing is stored on it.

const zip = require('./zip');

let nextId = 1;

function join(dir, name) {
  return (dir.replace(/\/+$/, '') + '/' + name).replace(/^\/*/, '/');
}
function base(p) {
  return p.replace(/\/+$/, '').split('/').pop();
}
function dirOf(p) {
  return p.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/';
}
function withSuffix(name, n) {
  const m = /^(.*?)(\.[^.]*)?$/.exec(name);
  return m[1] + ' (' + n + ')' + (m[2] || '');
}

class Jobs {
  constructor(getBackend) {
    this.getBackend = getBackend;
    this.jobs = [];
  }

  list() {
    return this.jobs.map((j) => {
      const o = Object.assign({}, j);
      delete o.cancelFlag;
      return o;
    });
  }

  clear() {
    this.jobs = this.jobs.filter((j) => j.state === 'running' || j.state === 'queued');
  }

  cancel(id) {
    const j = this.jobs.find((x) => x.id === id);
    if (j) j.cancelFlag = true;
  }

  start(spec) {
    const job = {
      id: nextId++, op: spec.op, state: 'queued', files: 0, filesDone: 0, bytes: 0, bytesDone: 0,
      current: '', error: null, items: spec.paths.length, dest: spec.dest, created: Date.now(), cancelFlag: false,
    };
    this.jobs.push(job);
    const prev = this.chain || Promise.resolve();
    this.chain = prev.then(() => this._run(job, spec)).catch(() => {});
    return job.id;
  }

  async _run(job, spec) {
    job.state = 'running';
    try {
      const src = this.getBackend(spec.c);
      const dst = this.getBackend(spec.dest.c);
      if (spec.op === 'zip') await this._zip(job, src, spec.paths);
      else if (spec.op === 'unzip') { for (const p of spec.paths) if (!job.cancelFlag) await this._unzip(job, src, p); }
      else for (const p of spec.paths) {
        if (job.cancelFlag) break;
        const target = join(spec.dest.p, base(p));
        if (spec.c === spec.dest.c && (spec.dest.p + '/').indexOf(p.replace(/\/+$/, '') + '/') === 0) {
          throw Object.assign(new Error('Cannot copy a folder into itself'), { code: 'EINVAL' });
        }
        if (spec.op === 'move' && spec.c === spec.dest.c && src.canRename && src.canRename(p, target)) {
          job.current = base(p);
          await src.rename(p, await this._free(dst, target));
          job.filesDone++;
          continue;
        }
        await this._copy(job, src, p, dst, target);
        if (spec.op === 'move' && !job.cancelFlag) await src.remove(p);
      }
      job.state = job.cancelFlag ? 'cancelled' : 'done';
    } catch (e) {
      job.state = 'error';
      job.error = { code: e.code || 'EIO', message: e.message };
    }
    job.current = '';
    job.finished = Date.now();
  }

  // One archive next to the first item: "<item>.zip" for one item, "<folder>.zip" for several.
  async _zip(job, b, paths) {
    if (!paths.length) return;
    const dir = dirOf(paths[0]);
    const name = (paths.length === 1 ? base(paths[0]) : (base(dir) || 'Archive')) + '.zip';
    const to = await this._free(b, join(dir, name));
    job.current = base(to);
    const w = await b.openWrite(to, false);
    let ok = false;
    try {
      await zip.writeZip(b, paths, w, {
        cancelled: () => job.cancelFlag,
        onFile: (n, size) => { job.files++; job.bytes += size; job.current = n; },
        onBytes: (n) => { job.bytesDone += n; },
        done: () => { job.filesDone++; },
      });
      ok = !job.cancelFlag;
    } finally {
      await w.close();
      if (!ok) { try { await b.remove(to); } catch (e) { /* best effort */ } }
    }
  }

  // Into a new folder named after the archive, next to it.
  async _unzip(job, b, p) {
    const folder = await this._free(b, join(dirOf(p), base(p).replace(/\.zip$/i, '') || 'Archive'));
    await zip.extractZip(b, p, b, folder, {
      cancelled: () => job.cancelFlag,
      onTotal: (files, bytes) => { job.files += files; job.bytes += bytes; },
      onFile: (n) => { job.current = n; },
      onBytes: (n) => { job.bytesDone += n; },
      free: (q) => this._free(b, q),
      done: () => { job.filesDone++; },
    });
  }

  async _exists(b, p) {
    try { await b.stat(p); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  }

  async _free(b, p) {
    if (!(await this._exists(b, p))) return p;
    const dir = p.slice(0, p.lastIndexOf('/')) || '/';
    for (let n = 2; n < 1000; n++) {
      const q = join(dir, withSuffix(base(p), n));
      if (!(await this._exists(b, q))) return q;
    }
    throw Object.assign(new Error('No free name'), { code: 'EEXIST' });
  }

  async _copy(job, src, from, dst, to) {
    if (job.cancelFlag) return;
    const st = await src.stat(from);
    if (st.isDirectory) {
      if (!(await this._exists(dst, to))) await dst.mkdir(to);
      for (const e of await src.list(from)) await this._copy(job, src, join(from, e.name), dst, join(to, e.name));
      return;
    }
    to = await this._free(dst, to);
    job.files++;
    job.bytes += st.size;
    job.current = base(from);
    const w = await dst.openWrite(to, false, st.size);
    let ok = false;
    try {
      const chunk = Math.min(w.chunkSize(), 1048576);
      await new Promise((resolve, reject) => {
        const rs = src.createReadStream(from, {});
        let pending = [], pendingLen = 0, offset = 0, writing = false, ended = false;
        const flush = async (final) => {
          if (writing) return;
          writing = true;
          try {
            while (pendingLen >= chunk || (final && pendingLen)) {
              const buf = Buffer.concat(pending);
              const n = final ? buf.length : Math.floor(buf.length / chunk) * chunk;
              const out = buf.slice(0, n);
              pending = n < buf.length ? [buf.slice(n)] : [];
              pendingLen = buf.length - n;
              await w.write(offset, out);
              offset += out.length;
              job.bytesDone += out.length;
              if (job.cancelFlag) throw Object.assign(new Error('Cancelled'), { code: 'ECANCELED' });
            }
          } finally {
            writing = false;
          }
          if (ended && !pendingLen) resolve();
          else if (rs.isPaused()) rs.resume();
        };
        rs.on('data', (d) => {
          pending.push(d);
          pendingLen += d.length;
          if (pendingLen >= chunk) {
            rs.pause();
            flush(false).catch((e) => { rs.destroy(); reject(e); });
          }
        });
        rs.on('end', () => {
          ended = true;
          flush(true).catch(reject);
        });
        rs.on('error', reject);
      });
      ok = true;
      job.filesDone++;
    } finally {
      await w.close();
      if (!ok) { try { await dst.remove(to); } catch (e) { /* best effort */ } }
    }
  }
}

module.exports = Jobs;
