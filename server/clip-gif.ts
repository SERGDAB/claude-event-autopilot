// P2 L2: animated GIF encoder with no native libraries and no ffmpeg, for `autopilot clip` (social sites take GIF,
// not animated WebP). The encoder is plain JavaScript in a string because it runs inside the clip's encoder page
// (headless Chrome hands it each canvas frame's RGBA); `encodeGif` runs the same source in Node for tests.
// Per frame: only the rectangle that changed since the last frame is stored (frames with no change just lengthen the
// previous one), with its own 256-colour palette chosen by popularity of 15-bit colours (screen captures of web pages
// have few colours, so this keeps text sharp without dithering), LZW-coded as GIF89a. Loops forever.
export const GIF_ENCODER_JS = String.raw`function gifEncode(frames, w, h) {
  var out = [];
  var byte = function (b) { out.push(b & 255); };
  var word = function (n) { out.push(n & 255, (n >> 8) & 255); };
  var str = function (s) { for (var i = 0; i < s.length; i++) out.push(s.charCodeAt(i)); };
  str('GIF89a'); word(w); word(h); byte(0x70); byte(0); byte(0); // no global colour table
  byte(0x21); byte(0xff); byte(11); str('NETSCAPE2.0'); byte(3); byte(1); word(0); byte(0); // loop forever
  var prev = null, pending = null;
  function flush() {
    if (!pending) return;
    var p = pending;
    byte(0x21); byte(0xf9); byte(4); byte(0x04); word(Math.max(2, Math.round(p.ms / 10))); byte(0); byte(0); // keep frame
    byte(0x2c); word(p.x); word(p.y); word(p.w); word(p.h); byte(0x87); // local colour table, 256 entries
    for (var i = 0; i < 256; i++) { var c = p.pal[i] || 0; byte(c >> 16); byte(c >> 8); byte(c); }
    lzw(p.idx);
    pending = null;
  }
  function lzw(idx) {
    var MIN = 8, CLEAR = 256, EOI = 257;
    byte(MIN);
    var buf = [], cur = 0, bits = 0, size = MIN + 1, next = EOI + 1;
    var dict = new Map();
    var emit = function (code) {
      cur |= code << bits; bits += size;
      while (bits >= 8) { buf.push(cur & 255); cur >>>= 8; bits -= 8; }
    };
    emit(CLEAR);
    var prefix = idx[0];
    for (var i = 1; i < idx.length; i++) {
      var k = idx[i], key = prefix * 256 + k, hit = dict.get(key);
      if (hit !== undefined) { prefix = hit; continue; }
      emit(prefix);
      if (next < 4096) { dict.set(key, next++); if (next > (1 << size) && size < 12) size++; }
      else { emit(CLEAR); dict.clear(); size = MIN + 1; next = EOI + 1; }
      prefix = k;
    }
    emit(prefix); emit(EOI);
    if (bits > 0) buf.push(cur & 255);
    for (var o = 0; o < buf.length; o += 255) { var n = Math.min(255, buf.length - o); byte(n); for (var j = 0; j < n; j++) out.push(buf[o + j]); }
    byte(0);
  }
  for (var f = 0; f < frames.length; f++) {
    var px = frames[f].rgba, ms = frames[f].ms;
    var x0 = 0, y0 = 0, x1 = w - 1, y1 = h - 1;
    if (prev) {
      x0 = w; y0 = h; x1 = -1; y1 = -1;
      for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
        var q = (y * w + x) * 4;
        if (px[q] !== prev[q] || px[q + 1] !== prev[q + 1] || px[q + 2] !== prev[q + 2]) {
          if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
      }
      if (x1 < 0) { if (pending) pending.ms += ms; continue; } // nothing changed: hold the previous frame longer
    }
    flush();
    var rw = x1 - x0 + 1, rh = y1 - y0 + 1;
    var count = new Uint32Array(32768), sr = new Float64Array(32768), sg = new Float64Array(32768), sb = new Float64Array(32768);
    var bins = new Uint16Array(rw * rh);
    for (var yy = 0; yy < rh; yy++) for (var xx = 0; xx < rw; xx++) {
      var p4 = ((y0 + yy) * w + x0 + xx) * 4, r = px[p4], g = px[p4 + 1], b = px[p4 + 2];
      var bin = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      bins[yy * rw + xx] = bin; count[bin]++; sr[bin] += r; sg[bin] += g; sb[bin] += b;
    }
    var used = [];
    for (var u = 0; u < 32768; u++) if (count[u]) used.push(u);
    used.sort(function (a, b2) { return count[b2] - count[a]; });
    var top = used.slice(0, 256), pal = [], map = new Int16Array(32768).fill(-1);
    for (var t = 0; t < top.length; t++) {
      var c0 = top[t], n0 = count[c0];
      pal.push((Math.round(sr[c0] / n0) << 16) | (Math.round(sg[c0] / n0) << 8) | Math.round(sb[c0] / n0));
      map[c0] = t;
    }
    for (var m = 256; m < used.length; m++) { // rare colours: nearest palette entry
      var cb = used[m], cn = count[cb], R = sr[cb] / cn, G = sg[cb] / cn, B = sb[cb] / cn, best = 0, bd = Infinity;
      for (var e = 0; e < pal.length; e++) {
        var dr = R - (pal[e] >> 16), dg = G - ((pal[e] >> 8) & 255), db = B - (pal[e] & 255), d = dr * dr * 2 + dg * dg * 3 + db * db;
        if (d < bd) { bd = d; best = e; }
      }
      map[cb] = best;
    }
    var idx = new Uint8Array(rw * rh);
    for (var z = 0; z < idx.length; z++) idx[z] = map[bins[z]];
    pending = { x: x0, y: y0, w: rw, h: rh, pal: pal, idx: idx, ms: ms };
    prev = px;
  }
  flush();
  byte(0x3b);
  return new Uint8Array(out);
}`;

/** Minimal GIF decoder for tests and clip checks: composites every frame (local tables, disposal "keep") into RGBA. */
export function decodeGif(buf: Uint8Array): { w: number; h: number; frames: { rgba: Uint8Array; ms: number }[]; loop: boolean } {
  let o = 0;
  const u8 = () => buf[o++];
  const u16 = () => { const v = buf[o] | (buf[o + 1] << 8); o += 2; return v; };
  const sig = String.fromCharCode(...buf.subarray(0, 6));
  if (sig !== 'GIF89a' && sig !== 'GIF87a') throw new Error('not a GIF');
  o = 6;
  const w = u16(), h = u16(), flags = u8(); o += 2;
  let gct: number[] | null = null;
  if (flags & 0x80) { const n = 2 << (flags & 7); gct = []; for (let i = 0; i < n; i++) { gct.push((buf[o] << 16) | (buf[o + 1] << 8) | buf[o + 2]); o += 3; } }
  const canvas = new Uint8Array(w * h * 4);
  const frames: { rgba: Uint8Array; ms: number }[] = [];
  let delay = 0, loop = false;
  const blocks = () => { const parts: number[] = []; for (let n = u8(); n; n = u8()) { for (let i = 0; i < n; i++) parts.push(buf[o + i]); o += n; } return parts; };
  for (;;) {
    const b = u8();
    if (b === 0x3b || b === undefined) break;
    if (b === 0x21) {
      const label = u8();
      if (label === 0xf9) { o++; u8(); delay = u16() * 10; u8(); u8(); }
      else { const d = blocks(); if (label === 0xff && String.fromCharCode(...d.slice(0, 11)) === 'NETSCAPE2.0') loop = true; continue; }
      continue;
    }
    if (b !== 0x2c) throw new Error(`bad block 0x${b.toString(16)} at ${o - 1}`);
    const x = u16(), y = u16(), fw = u16(), fh = u16(), f = u8();
    let table = gct;
    if (f & 0x80) { const n = 2 << (f & 7); table = []; for (let i = 0; i < n; i++) { table.push((buf[o] << 16) | (buf[o + 1] << 8) | buf[o + 2]); o += 3; } }
    if (f & 0x40) throw new Error('interlaced GIFs are not supported here');
    const min = u8();
    const data = blocks();
    // LZW decode
    const clear = 1 << min, eoi = clear + 1;
    let size = min + 1, next = eoi + 1, bits = 0, cur = 0, p = 0, prev = -1;
    const pre = new Int32Array(4096), suf = new Uint8Array(4096), len = new Int32Array(4096);
    for (let i = 0; i < clear; i++) { pre[i] = -1; suf[i] = i; len[i] = 1; }
    const out: number[] = [];
    const emit = (code: number) => { const s: number[] = []; for (let c = code; c >= 0; c = pre[c]) s.push(suf[c]); for (let i = s.length - 1; i >= 0; i--) out.push(s[i]); };
    const first = (code: number) => { let c = code; while (pre[c] >= 0) c = pre[c]; return suf[c]; };
    for (;;) {
      while (bits < size && p < data.length) { cur |= data[p++] << bits; bits += 8; }
      if (bits < size) break;
      const code = cur & ((1 << size) - 1); cur >>>= size; bits -= size;
      if (code === clear) { size = min + 1; next = eoi + 1; prev = -1; continue; }
      if (code === eoi) break;
      if (prev < 0) { emit(code); prev = code; continue; }
      if (code < next) { emit(code); if (next < 4096) { pre[next] = prev; suf[next] = first(code); len[next] = len[prev] + 1; next++; } }
      else { if (next < 4096) { pre[next] = prev; suf[next] = first(prev); len[next] = len[prev] + 1; next++; } emit(code); }
      if (next === 1 << size && size < 12) size++;
      prev = code;
    }
    if (out.length < fw * fh) throw new Error(`frame ${frames.length}: ${out.length} of ${fw * fh} pixels`);
    for (let yy = 0; yy < fh; yy++) for (let xx = 0; xx < fw; xx++) {
      const c = table![out[yy * fw + xx]], q = ((y + yy) * w + x + xx) * 4;
      canvas[q] = c >> 16; canvas[q + 1] = (c >> 8) & 255; canvas[q + 2] = c & 255; canvas[q + 3] = 255;
    }
    frames.push({ rgba: canvas.slice(), ms: delay });
  }
  return { w, h, frames, loop };
}

type GifFrame ={ rgba: Uint8Array | Uint8ClampedArray; ms: number };
let fn: ((frames: GifFrame[], w: number, h: number) => Uint8Array) | null = null;

/** Encode RGBA frames (each w*h*4 bytes) into an animated GIF (Node side; the clip encoder runs the same code in Chrome). */
export function encodeGif(frames: GifFrame[], w: number, h: number): Buffer {
  if (!frames.length) throw new Error('no frames');
  if (frames.some((f) => f.rgba.length !== w * h * 4)) throw new Error('frame size does not match');
  fn ??= new Function(`${GIF_ENCODER_JS}; return gifEncode;`)() as typeof fn;
  return Buffer.from(fn!(frames, w, h));
}
