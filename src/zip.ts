// Minimal ZIP reader (Node stdlib only) for the Pipelines Artifacts download: the signed artifact URL serves the
// artifact as a zip. Stored (method 0) and deflate (method 8) entries are supported; everything else, any structural
// surprise, a duplicate entry or an oversized file is a refusal, never a guess.
import { inflateRawSync } from 'node:zlib';

export function zipEntries(buf: Buffer, names: readonly string[], maxBytesPerFile: number): Record<string, string> | null {
  if (buf.length < 22) return null;
  // End of central directory: signature 0x06054b50, searched backwards for a ZIP comment.
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 22 - 65536; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const out: Record<string, string> = {};
  const wanted = new Set(names);
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const uncompressedSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    if (p + 46 + nameLen + extraLen + commentLen > buf.length) return null;
    // The cursor advances for EVERY central-directory record: a directory or unrelated member before a required file must not desync the walk.
    const advance = 46 + nameLen + extraLen + commentLen;
    if (!wanted.has(name)) { p += advance; continue; }
    if (out[name] !== undefined) return null; // duplicate entry: refused
    if (uncompressedSize > maxBytesPerFile) return null;
    // Local file header: variable name/extra lengths must be re-read here.
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) return null;
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compressedSize > buf.length) return null;
    const data = buf.subarray(dataStart, dataStart + compressedSize);
    let text: Buffer;
    try {
      if (method === 0) text = data;
      // Decompression itself is bounded: a malicious entry cannot inflate past the cap inside zlib.
      else if (method === 8) text = inflateRawSync(data, { maxOutputLength: maxBytesPerFile });
      else return null;
    } catch { return null; }
    if (text.length !== uncompressedSize || text.length > maxBytesPerFile) return null;
    out[name] = text.toString('utf8');
    p += advance;
  }
  return wanted.size === Object.keys(out).length ? out : null;
}
