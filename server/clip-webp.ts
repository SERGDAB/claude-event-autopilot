// P2 F1: animated WebP muxer, no native libraries. Takes still WebP images (from canvas.toDataURL('image/webp')) of
// one size and wraps their image chunks (ALPH, VP8, VP8L) into ANMF frames of an animated WebP:
//   RIFF <size> WEBP | VP8X (animation [+ alpha]) | ANIM (background, loop) | ANMF* (offset 0,0, size, duration, data)
// Spec: https://developers.google.com/speed/webp/docs/riff_container
export type Chunk = { fourcc: string; data: Buffer };

export function parseWebp(buf: Buffer): Chunk[] {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') throw new Error('not a WebP file');
  const end = Math.min(buf.length, 8 + buf.readUInt32LE(4));
  const chunks: Chunk[] = [];
  for (let off = 12; off + 8 <= end;) {
    const fourcc = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (off + 8 + size > end) throw new Error(`truncated WebP chunk ${fourcc}`);
    chunks.push({ fourcc, data: buf.subarray(off + 8, off + 8 + size) });
    off += 8 + size + (size & 1);
  }
  return chunks;
}

function chunk(fourcc: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(fourcc, 0, 'ascii');
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, ...(data.length & 1 ? [Buffer.alloc(1)] : [])]);
}

const u24 = (n: number) => { const b = Buffer.alloc(3); b.writeUIntLE(n, 0, 3); return b; };

/** Image chunks of a still WebP (what goes inside an ANMF frame). */
export function imageChunks(still: Buffer): Chunk[] {
  const img = parseWebp(still).filter((c) => c.fourcc === 'ALPH' || c.fourcc === 'VP8 ' || c.fourcc === 'VP8L');
  if (!img.some((c) => c.fourcc === 'VP8 ' || c.fourcc === 'VP8L')) throw new Error('WebP without image data');
  return img;
}

export function animatedWebp(frames: { webp: Buffer; ms: number }[], width: number, height: number, loop = 0): Buffer {
  if (!frames.length) throw new Error('no frames');
  let alpha = false;
  const anmf = frames.map((f) => {
    const img = imageChunks(f.webp);
    if (img.some((c) => c.fourcc === 'ALPH' || c.fourcc === 'VP8L')) alpha = true;
    const head = Buffer.concat([u24(0), u24(0), u24(width - 1), u24(height - 1), u24(Math.max(1, Math.min(0xffffff, Math.round(f.ms)))), Buffer.from([0x02])]); // no blending, no disposal
    return chunk('ANMF', Buffer.concat([head, ...img.map((c) => chunk(c.fourcc, c.data))]));
  });
  const vp8x = Buffer.concat([Buffer.from([0x02 | (alpha ? 0x10 : 0), 0, 0, 0]), u24(width - 1), u24(height - 1)]);
  const anim = Buffer.alloc(6);
  anim.writeUInt32LE(0xff000000, 0); // background: opaque black (BGRA)
  anim.writeUInt16LE(loop, 4);
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), chunk('VP8X', vp8x), chunk('ANIM', anim), ...anmf]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}
