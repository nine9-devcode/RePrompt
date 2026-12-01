/**
 * Reads the text chunks (tEXt, iTXt, zTXt) of a PNG file into a keyword -> text map.
 *
 * Written by hand rather than leaning on exifr, which missed two cases that matter here:
 *
 *  - iTXt. Python's PIL (used by A1111 and ComfyUI) writes iTXt instead of tEXt as soon as
 *    the text holds a character outside Latin-1: Thai, Japanese, emoji, or just the curly
 *    quotes and em dashes that come with copy-pasted prompts. exifr returned nothing.
 *  - Chunks far into the file. exifr only scans the start of a file, so a prompt chunk
 *    stored after a large workflow chunk was never reached.
 *
 * This walks every chunk in the file. Returns null when the input is not a PNG.
 */

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export async function readPngTextChunks(file: Blob): Promise<Record<string, string> | null> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length < SIGNATURE.length || SIGNATURE.some((b, i) => bytes[i] !== b)) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const texts: Record<string, string> = {};
  let offset = SIGNATURE.length;

  // Each chunk: 4-byte length, 4-byte type, data, 4-byte CRC. The CRC is not checked: a
  // damaged checksum should not stop the prompt from being read.
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const start = offset + 8;
    const end = start + length;
    if (end > bytes.length) break; // truncated file: keep what was read so far

    if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
      try {
        const entry = await decodeTextChunk(type, bytes.subarray(start, end));
        // The first occurrence wins, matching how PNG readers usually treat duplicates.
        if (entry && !(entry.keyword in texts)) texts[entry.keyword] = entry.text;
      } catch {
        // One malformed chunk (bad zlib data, say) should not hide the others.
      }
    }

    if (type === 'IEND') break;
    offset = end + 4;
  }

  return texts;
}

async function decodeTextChunk(
  type: string,
  data: Uint8Array
): Promise<{ keyword: string; text: string } | null> {
  const keywordEnd = data.indexOf(0);
  if (keywordEnd <= 0) return null;
  const keyword = latin1(data.subarray(0, keywordEnd));
  const rest = data.subarray(keywordEnd + 1);

  if (type === 'tEXt') {
    return { keyword, text: latin1(rest) };
  }

  if (type === 'zTXt') {
    // 1 byte compression method (always 0 = zlib), then the compressed Latin-1 text.
    return { keyword, text: latin1(await inflate(rest.subarray(1))) };
  }

  // iTXt: compression flag, compression method, language tag\0, translated keyword\0, UTF-8 text.
  const compressed = rest[0] === 1;
  const languageEnd = rest.indexOf(0, 2);
  if (languageEnd < 0) return null;
  const translatedEnd = rest.indexOf(0, languageEnd + 1);
  if (translatedEnd < 0) return null;

  const payload = rest.subarray(translatedEnd + 1);
  const utf8 = compressed ? await inflate(payload) : payload;
  return { keyword, text: new TextDecoder('utf-8').decode(utf8) };
}

/**
 * Exact Latin-1. TextDecoder('latin1') is really windows-1252 per the Encoding spec and
 * maps 0x80-0x9F differently, so the bytes are converted directly.
 */
function latin1(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return out;
}

/** PNG compresses with zlib, which the Compression Streams API calls "deflate". */
async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
