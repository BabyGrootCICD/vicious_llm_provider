// Tiny dependency-free rasterizer for the email dashboard images (Workers have no canvas):
// an indexed-colour canvas, a 5x7 ASCII bitmap font, and PNG / animated GIF encoders.

/** Classic 5x7 font, printable ASCII 0x20..0x7E: 5 column bytes per glyph, bit 0 = top row. */
const FONT_HEX =
  '0000000000' + '00005f0000' + '0007000700' + '147f147f14' + '242a7f2a12' + '2313086462' + '3649552250' + '0005030000' +
  '001c224100' + '0041221c00' + '2a1c7f1c2a' + '08083e0808' + '0050300000' + '0808080808' + '0060600000' + '2010080402' +
  '3e5149453e' + '00427f4000' + '4261514946' + '2141454b31' + '1814127f10' + '2745454539' + '3c4a494930' + '0171090503' +
  '3649494936' + '064949291e' + '0036360000' + '0056360000' + '0814224100' + '1414141414' + '0041221408' + '0201510906' +
  '324979413e' + '7e1111117e' + '7f49494936' + '3e41414122' + '7f4141221c' + '7f49494941' + '7f09090901' + '3e4149497a' +
  '7f0808087f' + '00417f4100' + '2040413f01' + '7f08142241' + '7f40404040' + '7f020c027f' + '7f0408107f' + '3e4141413e' +
  '7f09090906' + '3e4151215e' + '7f09192946' + '4649494931' + '01017f0101' + '3f4040403f' + '1f2040201f' + '3f4038403f' +
  '6314081463' + '0708700807' + '6151494543' + '007f414100' + '0204081020' + '0041417f00' + '0402010204' + '4040404040' +
  '0001020400' + '2054545478' + '7f48444438' + '3844444420' + '384444487f' + '3854545418' + '087e090102' + '0c5252523e' +
  '7f08040478' + '00447d4000' + '2040443d00' + '7f10284400' + '00417f4000' + '7c04180478' + '7c08040478' + '3844444438' +
  '7c14141408' + '081414187c' + '7c08040408' + '4854545420' + '043f444020' + '3c4040207c' + '1c2040201c' + '3c4030403c' +
  '4428102844' + '0c5050503c' + '4464544c44' + '0008364100' + '00007f0000' + '0041360800' + '0201020402';

const FONT = new Uint8Array(FONT_HEX.length / 2);
for (let i = 0; i < FONT.length; i++) FONT[i] = parseInt(FONT_HEX.slice(i * 2, i * 2 + 2), 16);

export const GLYPHS = FONT.length / 5;
export const charWidth = (scale: number) => 6 * scale;
export const textWidth = (s: string, scale: number) => s.length * charWidth(scale) - scale;

export type Rgb = [number, number, number];

export class Canvas {
  readonly pixels: Uint8Array;
  constructor(readonly width: number, readonly height: number, readonly palette: Rgb[], background = 0) {
    if (palette.length > 256) throw new Error('palette > 256');
    this.pixels = new Uint8Array(width * height).fill(background);
  }

  fillRect(x: number, y: number, w: number, h: number, colour: number) {
    const x0 = Math.max(0, Math.floor(x)), y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.floor(x + w)), y1 = Math.min(this.height, Math.floor(y + h));
    for (let yy = y0; yy < y1; yy++) this.pixels.fill(colour, yy * this.width + x0, yy * this.width + x1);
  }

  /** Draws ASCII text (other characters render as '?'); returns the x after the text. */
  text(x: number, y: number, s: string, colour: number, scale = 2, bold = false): number {
    for (const ch of s) {
      let code = ch.charCodeAt(0) - 0x20;
      if (code < 0 || code >= GLYPHS) code = '?'.charCodeAt(0) - 0x20;
      for (let col = 0; col < 5; col++) {
        const bits = FONT[code * 5 + col];
        for (let row = 0; row < 7; row++) {
          if (bits & (1 << row)) this.fillRect(x + col * scale, y + row * scale, scale + (bold ? 1 : 0), scale, colour);
        }
      }
      x += charWidth(scale);
    }
    return x;
  }

  clone(): Canvas {
    const c = new Canvas(this.width, this.height, this.palette);
    c.pixels.set(this.pixels);
    return c;
  }
}

// ---- PNG (colour type 3, 8-bit palette) ---------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes: Uint8Array, crc = 0xffffffff): number {
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return crc;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, (crc32(out.subarray(4, 8 + data.length)) ^ 0xffffffff) >>> 0);
  return out;
}

/** zlib-wrapped deflate via the platform's CompressionStream (Workers, Node 18+). */
async function zlib(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function encodePng(c: Canvas): Promise<Uint8Array> {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, c.width);
  dv.setUint32(4, c.height);
  ihdr.set([8, 3, 0, 0, 0], 8); // bit depth 8, palette, deflate, filter 0, no interlace
  const plte = new Uint8Array(c.palette.length * 3);
  c.palette.forEach((rgb, i) => plte.set(rgb, i * 3));
  const raw = new Uint8Array((c.width + 1) * c.height);
  for (let y = 0; y < c.height; y++) raw.set(c.pixels.subarray(y * c.width, (y + 1) * c.width), y * (c.width + 1) + 1);
  return concat([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('PLTE', plte), chunk('IDAT', await zlib(raw)), chunk('IEND', new Uint8Array(0)),
  ]);
}

// ---- GIF89a (animated, looping) -----------------------------------------------------------

function lzw(indices: Uint8Array, minCodeSize: number): Uint8Array {
  const alphabet = 1 << minCodeSize;
  const clear = alphabet, eoi = alphabet + 1;
  // child[code * alphabet + k] = next code (0 = none); codes < 4096.
  const child = new Int16Array(4096 * alphabet);
  let codeSize = minCodeSize + 1, next = eoi + 1;
  const out: number[] = [];
  let acc = 0, bits = 0;
  const emit = (code: number) => {
    acc |= code << bits;
    bits += codeSize;
    while (bits >= 8) { out.push(acc & 0xff); acc >>>= 8; bits -= 8; }
  };
  emit(clear);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i];
    const found = child[prefix * alphabet + k];
    if (found) { prefix = found; continue; }
    emit(prefix);
    if (next === 4096) {
      emit(clear);
      child.fill(0);
      codeSize = minCodeSize + 1;
      next = eoi + 1;
    } else {
      if (next >= 1 << codeSize) codeSize++;
      child[prefix * alphabet + k] = next++;
    }
    prefix = k;
  }
  emit(prefix);
  emit(eoi);
  if (bits > 0) out.push(acc & 0xff);
  // Data sub-blocks of at most 255 bytes, then the block terminator.
  const blocks: number[] = [];
  for (let i = 0; i < out.length; i += 255) {
    const n = Math.min(255, out.length - i);
    blocks.push(n, ...out.slice(i, i + n));
  }
  blocks.push(0);
  return new Uint8Array(blocks);
}

/** Frames share the first frame's size and palette; `delays` in 1/100 s, one per frame. */
export function encodeGif(frames: Canvas[], delays: number[]): Uint8Array {
  const { width, height, palette } = frames[0];
  let depth = 1;
  while (1 << depth < palette.length) depth++;
  const minCodeSize = Math.max(2, depth);
  const table = new Uint8Array(3 << depth);
  palette.forEach((rgb, i) => table.set(rgb, i * 3));
  const u16 = (n: number) => [n & 0xff, (n >> 8) & 0xff];
  const parts: Uint8Array[] = [
    new TextEncoder().encode('GIF89a'),
    new Uint8Array([...u16(width), ...u16(height), 0x80 | ((depth - 1) << 4) | (depth - 1), 0, 0]),
    table,
    // NETSCAPE2.0 application extension: loop forever.
    new Uint8Array([0x21, 0xff, 0x0b, ...new TextEncoder().encode('NETSCAPE2.0'), 0x03, 0x01, 0, 0, 0]),
  ];
  frames.forEach((f, i) => {
    parts.push(new Uint8Array([0x21, 0xf9, 0x04, 0x04, ...u16(delays[i] ?? 10), 0, 0])); // dispose: leave in place
    parts.push(new Uint8Array([0x2c, 0, 0, 0, 0, ...u16(width), ...u16(height), 0]));
    parts.push(new Uint8Array([minCodeSize]), lzw(f.pixels, minCodeSize));
  });
  parts.push(new Uint8Array([0x3b]));
  return concat(parts);
}
