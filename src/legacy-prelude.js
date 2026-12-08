'use strict';
// Runtime fills for Node 0.12 (webOS 4.x), loaded first by the legacy service
// build (tools/build-legacy.js). Language features come from Babel + core-js;
// this file covers the Node APIs that appeared later: Buffer.from/alloc,
// Buffer#subarray/indexOf, and streams built from an options object.
var stream = require('stream');
var util = require('util');

var B = Buffer;

// Test hook: make a modern Node look like 0.12 for the Buffer API (tools/build-legacy.js tests).
// (On modern Node `new Buffer()` itself calls Buffer.from, so construction keeps the native one.)
var make = function (a, b) { return new B(a, b); };
if (process.env.NF_SIMULATE_OLD_NODE) {
  var nativeFrom = B.from, nativeAlloc = B.alloc;
  make = function (a, b) { return typeof a === 'number' ? nativeAlloc.call(B, a) : nativeFrom.call(B, a, b); };
  delete B.alloc; delete B.allocUnsafe; delete B.from;
  B.prototype.subarray = undefined; B.prototype.indexOf = undefined; B.prototype.lastIndexOf = undefined; B.prototype.includes = undefined;
}

// 'latin1' arrived in Node 6.4; older Node knows the same encoding as 'binary'.
if (!B.isEncoding('latin1')) {
  var enc1 = function (e) { return typeof e === 'string' && e.toLowerCase() === 'latin1' ? 'binary' : e; };
  var makeOrig = make;
  make = function (a, b) { return makeOrig(a, enc1(b)); };
  var P0 = B.prototype;
  var toStr = P0.toString, wr = P0.write, isEnc = B.isEncoding, byteLen = B.byteLength, fill0 = P0.fill;
  P0.toString = function (e, s, end) { return toStr.call(this, enc1(e), s, end); };
  P0.write = function (str, a, b, c) {
    // write(string, [offset], [length], [encoding]): the encoding can be any of the later arguments.
    return wr.call(this, str, enc1(a), enc1(b), enc1(c));
  };
  P0.fill = function (v, a, b, e) { return fill0.call(this, v, a, b, enc1(e)); };
  B.isEncoding = function (e) { return isEnc.call(B, enc1(e)); };
  B.byteLength = function (s, e) { return byteLen.call(B, s, enc1(e)); };
}

if (typeof B.alloc !== 'function') {
  B.alloc = function (size, fill, enc) {
    var b = make(size);
    b.fill(fill === undefined ? 0 : fill, 0, size, enc);
    return b;
  };
}
if (typeof B.allocUnsafe !== 'function') B.allocUnsafe = function (size) { return make(size); };
if (typeof B.from !== 'function' || B.from === Uint8Array.from) {
  B.from = function (v, encOrOffset, length) {
    if (typeof v === 'string') return make(v, encOrOffset || 'utf8');
    if (typeof ArrayBuffer !== 'undefined' && v instanceof ArrayBuffer) {
      var u = new Uint8Array(v, encOrOffset || 0, length === undefined ? v.byteLength - (encOrOffset || 0) : length);
      var out = make(u.length);
      for (var i = 0; i < u.length; i++) out[i] = u[i];
      return out;
    }
    if (v && typeof v.length === 'number') {
      var b = make(v.length);
      for (var j = 0; j < v.length; j++) b[j] = v[j];
      return b;
    }
    return make(v);
  };
}

var P = B.prototype;
// Buffer#slice is already a view on the same memory, like subarray.
if (typeof P.subarray !== 'function') {
  P.subarray = process.env.NF_SIMULATE_OLD_NODE
    ? function (s, e) { return Object.setPrototypeOf(Uint8Array.prototype.subarray.call(this, s, e), B.prototype); } // modern slice calls subarray
    : P.slice;
}

function bufIndexOf(buf, val, from, last) {
  var needle;
  if (typeof val === 'number') needle = [val & 255];
  else if (typeof val === 'string') needle = make(val);
  else needle = val;
  var n = needle.length, len = buf.length;
  if (from === undefined) from = last ? len - n : 0;
  if (from < 0) from = Math.max(0, len + from);
  var step = last ? -1 : 1;
  for (var i = Math.min(from, len - n); last ? i >= 0 : i <= len - n; i += step) {
    var k = 0;
    while (k < n && buf[i + k] === needle[k]) k++;
    if (k === n) return i;
  }
  return -1;
}
if (typeof P.indexOf !== 'function') P.indexOf = function (v, from) { return bufIndexOf(this, v, from, false); };
if (typeof P.lastIndexOf !== 'function') P.lastIndexOf = function (v, from) { return bufIndexOf(this, v, from, true); };
if (typeof P.includes !== 'function') P.includes = function (v, from) { return bufIndexOf(this, v, from, false) !== -1; };
if (typeof P.equals !== 'function') P.equals = function (o) { return B.compare(this, o) === 0; };

// Streams: Node 0.12 ignores read/write/transform/destroy given in the options
// and has no destroy(); add both.
function destroy(err) {
  if (this.destroyed) return this;
  this.destroyed = true;
  var self = this;
  var done = function (e) {
    if (e) self.emit('error', e);
    self.emit('close');
  };
  if (this._destroy) this._destroy(err || null, done); else process.nextTick(function () { done(err); });
  return this;
}
function wrap(name, methods) {
  var Orig = stream[name];
  if (!Orig || Orig.__nfWrapped) return;
  // No "if (!(this instanceof Wrapped)) return new Wrapped()" guard: Node's own
  // classes (net.Socket...) call stream.Duplex.call(this) and must be initialised in place.
  function Wrapped(opts) {
    Orig.call(this, opts);
    if (opts) {
      for (var i = 0; i < methods.length; i++) {
        var m = methods[i];
        if (typeof opts[m] === 'function') this['_' + m] = opts[m];
      }
      if (typeof opts.destroy === 'function') this._destroy = opts.destroy;
    }
  }
  // Same prototype as the original, not a subclass: Node 0.12's Writable checks
  // `this instanceof stream.Duplex`, and sockets built from the original class
  // (net loaded before this file, as webOS's service runner does) must still pass.
  Wrapped.prototype = Orig.prototype;
  Object.keys(Orig).forEach(function (k) { Wrapped[k] = Orig[k]; });
  if (typeof Wrapped.prototype.destroy !== 'function') Wrapped.prototype.destroy = destroy;
  Wrapped.__nfWrapped = true;
  stream[name] = Wrapped;
}
// Only Node versions that ignore these options (0.12) get the wrappers.
var probe = function () {};
var NEEDS_WRAP = new stream.Readable({ read: probe })._read !== probe || process.env.NF_SIMULATE_OLD_NODE;
if (NEEDS_WRAP) {
wrap('Readable', ['read']);
wrap('Writable', ['write']);
wrap('Duplex', ['read', 'write']);
wrap('Transform', ['transform', 'flush']);
wrap('PassThrough', []);
}
