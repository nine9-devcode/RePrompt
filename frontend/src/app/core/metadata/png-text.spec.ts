import { readPngTextChunks } from './png-text';

// Builds PNG files byte by byte so each case is exactly what a given tool writes.

const SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function concat(...parts: (Uint8Array | number[])[]): Uint8Array {
  const arrays = parts.map(p => (p instanceof Uint8Array ? p : new Uint8Array(p)));
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

/** CRC left at zero on purpose: the reader does not verify it. */
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  new DataView(out.buffer).setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  return out;
}

function png(...chunks: Uint8Array[]): Blob {
  const header = chunk('IHDR', new Uint8Array(13));
  const end = chunk('IEND', new Uint8Array(0));
  return new Blob([concat(SIGNATURE, header, ...chunks, end)]);
}

const latin1 = (s: string): Uint8Array => Uint8Array.from(s, c => c.charCodeAt(0));
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const tEXt = (key: string, value: string) => chunk('tEXt', concat(latin1(key), [0], latin1(value)));

/** The layout PIL's add_itxt writes: flag, method, empty language tag, empty translated keyword. */
async function iTXt(key: string, value: string, compressed = false): Promise<Uint8Array> {
  const body = compressed ? await deflate(utf8(value)) : utf8(value);
  return chunk('iTXt', concat(latin1(key), [0], [compressed ? 1 : 0, 0], [0], [0], body));
}

async function zTXt(key: string, value: string): Promise<Uint8Array> {
  return chunk('zTXt', concat(latin1(key), [0], [0], await deflate(latin1(value))));
}

const THAI = 'ภาพวาดสีน้ำ วัดอรุณยามเย็น “golden hour” — 🌇';

describe('readPngTextChunks', () => {
  it('returns null for something that is not a PNG', async () => {
    expect(await readPngTextChunks(new Blob([utf8('GIF89a...')]))).toBeNull();
    expect(await readPngTextChunks(new Blob([]))).toBeNull();
  });

  it('returns an empty map for a PNG with no text', async () => {
    expect(await readPngTextChunks(png())).toEqual({});
  });

  it('reads tEXt as exact Latin-1', async () => {
    // 0x96 is an en dash in windows-1252, which TextDecoder('latin1') actually uses.
    // Real Latin-1 maps it to U+0096.
    const result = await readPngTextChunks(png(tEXt('parameters', 'café \u0096')));
    expect(result?.['parameters']).toBe('café \u0096');
  });

  it('reads uncompressed iTXt as UTF-8 — what PIL writes for a Thai prompt', async () => {
    const result = await readPngTextChunks(png(await iTXt('parameters', THAI)));
    expect(result?.['parameters']).toBe(THAI);
  });

  it('reads compressed iTXt', async () => {
    const result = await readPngTextChunks(png(await iTXt('parameters', THAI, true)));
    expect(result?.['parameters']).toBe(THAI);
  });

  it('reads zTXt', async () => {
    const result = await readPngTextChunks(png(await zTXt('prompt', '{"3": {"class_type": "KSampler"}}')));
    expect(result?.['prompt']).toBe('{"3": {"class_type": "KSampler"}}');
  });

  it('finds a chunk that sits behind a large one', async () => {
    const bigWorkflow = tEXt('workflow', 'x'.repeat(600_000));
    const result = await readPngTextChunks(png(bigWorkflow, tEXt('prompt', 'found it')));
    expect(result?.['prompt']).toBe('found it');
    expect(result?.['workflow'].length).toBe(600_000);
  });

  it('finds text stored after the image data, which the PNG spec allows', async () => {
    const idat = chunk('IDAT', new Uint8Array(2048));
    expect((await readPngTextChunks(png(idat, tEXt('parameters', 'after IDAT'))))?.['parameters']).toBe(
      'after IDAT'
    );
  });

  it('keeps the first of two chunks with the same keyword', async () => {
    const result = await readPngTextChunks(png(tEXt('parameters', 'first'), tEXt('parameters', 'second')));
    expect(result?.['parameters']).toBe('first');
  });

  it('keeps what it read when the file is cut off mid-chunk', async () => {
    const whole = new Uint8Array(
      await png(tEXt('parameters', 'intact'), tEXt('prompt', 'y'.repeat(1000))).arrayBuffer()
    );
    const truncated = new Blob([whole.subarray(0, whole.length - 600)]);

    expect(await readPngTextChunks(truncated)).toEqual({ parameters: 'intact' });
  });

  it('skips a chunk with broken compressed data and still reads the rest', async () => {
    const broken = chunk('zTXt', concat(latin1('prompt'), [0], [0], [1, 2, 3, 4, 5]));
    const result = await readPngTextChunks(png(broken, tEXt('parameters', 'still here')));
    expect(result).toEqual({ parameters: 'still here' });
  });
});
