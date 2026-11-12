'use strict';
// NetrShareEnum (srvsvc opnum 15, level 1) over DCE/RPC on the \srvsvc pipe.

function uuid(s, major, minor) {
  const h = s.replace(/-/g, '');
  const b = Buffer.alloc(20);
  b.writeUInt32LE(parseInt(h.slice(0, 8), 16), 0);
  b.writeUInt16LE(parseInt(h.slice(8, 12), 16), 4);
  b.writeUInt16LE(parseInt(h.slice(12, 16), 16), 6);
  Buffer.from(h.slice(16), 'hex').copy(b, 8);
  b.writeUInt16LE(major, 16);
  b.writeUInt16LE(minor, 18);
  return b;
}

const SRVSVC = uuid('4b324fc8-1670-01d3-1278-5a47bf6ee188', 3, 0);
const NDR = uuid('8a885d04-1ceb-11c9-9fe8-08002b104860', 2, 0);

function header(type, callId, bodyLen) {
  const h = Buffer.alloc(16);
  h[0] = 5; h[1] = 0; h[2] = type; h[3] = 3; // first+last frag
  h[4] = 0x10; // little endian, ASCII, IEEE
  h.writeUInt16LE(16 + bodyLen, 8);
  h.writeUInt32LE(callId, 12);
  return h;
}

function bindPdu() {
  const b = Buffer.alloc(12);
  b.writeUInt16LE(4280, 0);
  b.writeUInt16LE(4280, 2);
  b[8] = 1; // one context
  const ctx = Buffer.alloc(4);
  ctx[2] = 1; // one transfer syntax
  const body = Buffer.concat([b, ctx, SRVSVC, NDR]);
  return Buffer.concat([header(11, 1, body.length), body]);
}

function ndrString(s) {
  const str = Buffer.from(s + '\0', 'utf16le');
  const n = str.length / 2;
  const h = Buffer.alloc(12);
  h.writeUInt32LE(n, 0);
  h.writeUInt32LE(0, 4);
  h.writeUInt32LE(n, 8);
  const pad = (4 - (str.length % 4)) % 4;
  return Buffer.concat([h, str, Buffer.alloc(pad)]);
}

function shareEnumPdu(server) {
  const parts = [];
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); parts.push(b); };
  u32(0x20000); parts.push(ndrString('\\\\' + server));
  u32(1); u32(1); u32(0x20004); // level 1, switch 1, container ptr
  u32(0); u32(0); // EntriesRead, Buffer (null)
  u32(0xffffffff); // PreferedMaximumLength
  u32(0x20008); u32(0); // resume handle
  const stub = Buffer.concat(parts);
  const req = Buffer.alloc(8);
  req.writeUInt32LE(stub.length, 0);
  req.writeUInt16LE(0, 4);
  req.writeUInt16LE(15, 6);
  const body = Buffer.concat([req, stub]);
  return Buffer.concat([header(0, 2, body.length), body]);
}

// Reads whole PDUs (possibly fragmented) from the pipe.
async function collect(first, readMore) {
  let buf = first.data, more = first.more;
  const stubs = [];
  for (;;) {
    while (buf.length < 16 || buf.length < buf.readUInt16LE(8)) {
      if (!more && buf.length >= 16 && buf.length >= buf.readUInt16LE(8)) break;
      const r = await readMore();
      if (!r.data.length) throw new Error('short DCE/RPC reply');
      buf = Buffer.concat([buf, r.data]);
      more = r.more;
    }
    const type = buf[2], flags = buf[3], fragLen = buf.readUInt16LE(8), authLen = buf.readUInt16LE(10);
    const pdu = buf.slice(0, fragLen);
    buf = buf.slice(fragLen);
    if (type === 3) throw new Error('DCE/RPC fault 0x' + pdu.readUInt32LE(24).toString(16));
    if (type !== 2) return { type, pdu };
    stubs.push(pdu.slice(24, fragLen - (authLen ? authLen + 8 : 0)));
    if (flags & 2) return { type, stub: Buffer.concat(stubs) };
    if (!buf.length && !more) {
      const r = await readMore();
      buf = r.data;
      more = r.more;
    }
  }
}

function parseShares(stub) {
  let o = 0;
  const u32 = () => { const v = stub.readUInt32LE(o); o += 4; return v; };
  const str = () => {
    const max = u32(); u32(); const actual = u32(); void max;
    const s = stub.slice(o, o + actual * 2).toString('utf16le').replace(/\0+$/, '');
    o += actual * 2;
    o += (4 - (o % 4)) % 4;
    return s;
  };
  u32(); u32(); // level, switch
  if (!u32()) return []; // container pointer
  const count = u32();
  if (!u32()) return []; // array pointer
  u32(); // max count
  const items = [];
  for (let i = 0; i < count; i++) items.push({ namePtr: u32(), type: u32(), remarkPtr: u32() });
  for (const it of items) {
    it.name = it.namePtr ? str() : '';
    it.remark = it.remarkPtr ? str() : '';
  }
  return items.map((it) => ({
    name: it.name,
    remark: it.remark,
    type: it.type & 0xff,
    special: !!(it.type & 0x80000000),
  }));
}

async function listShares(transceive, readMore, server) {
  const bind = await collect(await transceive(bindPdu()), readMore);
  if (bind.type !== 12) throw new Error('srvsvc bind rejected');
  const res = await collect(await transceive(shareEnumPdu(server)), readMore);
  return parseShares(res.stub)
    .filter((s) => s.type === 0)
    .map((s) => ({ name: s.name, remark: s.remark, hidden: s.special || /\$$/.test(s.name) }));
}

module.exports = { listShares };
