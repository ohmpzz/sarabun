import { BUILTIN_NORMALIZER_VERSION } from "./text.js";
import { ByteReader, ByteWriter, crc32 } from "./varint.js";

const MAGIC = [0x4b, 0x4e, 0x48, 0x41] as const; // "KNHA"
const FORMAT_VERSION = 1;
const HEADER_SIZE = 26;
const TRAILER_SIZE = 4; // CRC-32

export const FLAG_CUSTOM_NORMALIZE = 1 << 0;
export const FLAG_CUSTOM_TOKENIZE = 1 << 1;
const KNOWN_FLAGS_MASK = FLAG_CUSTOM_NORMALIZE | FLAG_CUSTOM_TOKENIZE;

export interface SnapshotData {
  readonly flags: number;
  readonly docCount: number;
  readonly termCount: number;
  readonly fields: readonly string[];
  readonly boosts: Float32Array;
  readonly avgFieldLengths: Float32Array;
  readonly k1: number;
  readonly b: number;
  readonly minTokenLength: number;
  readonly maxTokenLength: number;
  readonly segmenterFingerprint: number;
  readonly normalizerVersion: number;
  readonly stopwords: readonly string[];
  readonly docIds: readonly string[];
  /** Flat array of length docCount * fieldCount storing token count per doc/field. */
  readonly fieldLengths: Uint32Array;
  readonly fstBytes: Uint8Array;
  readonly postingsBytes: Uint8Array;
}

export function encodeSnapshot(data: SnapshotData): Uint8Array {
  const fieldCount = data.fields.length;
  if (fieldCount === 0 || fieldCount > 0xffff) {
    throw new RangeError(`Invalid field count: ${fieldCount}`);
  }
  if ((data.flags & ~KNOWN_FLAGS_MASK) !== 0) {
    throw new RangeError(
      `Unknown saraban format flags: 0x${data.flags.toString(16)}`,
    );
  }

  const estimated =
    HEADER_SIZE +
    TRAILER_SIZE +
    data.fstBytes.length +
    data.postingsBytes.length +
    data.docCount * 16 +
    256;
  const w = new ByteWriter(estimated);

  // Header (26 bytes)
  for (const byte of MAGIC) w.writeU8(byte);
  w.writeU16(FORMAT_VERSION);
  w.writeU16(data.flags & 0xffff);
  w.writeU32(data.docCount);
  w.writeU32(data.termCount);
  w.writeU16(fieldCount);
  w.writeF32(data.k1);
  w.writeF32(data.b);

  // Metadata (fields, boosts, avgFieldLengths)
  for (let f = 0; f < fieldCount; f++) {
    w.writeString(data.fields[f] ?? "");
    w.writeF32(data.boosts[f] ?? 1);
    w.writeF32(data.avgFieldLengths[f] ?? 0);
  }

  // Text config
  w.writeVarint(data.minTokenLength);
  w.writeVarint(data.maxTokenLength);
  w.writeU32(data.segmenterFingerprint);
  w.writeVarint(data.normalizerVersion);
  w.writeVarint(data.stopwords.length);
  for (const sw of data.stopwords) w.writeString(sw);

  // Document table
  for (let d = 0; d < data.docCount; d++) {
    w.writeString(data.docIds[d] ?? "");
    const base = d * fieldCount;
    for (let f = 0; f < fieldCount; f++) {
      w.writeVarint(data.fieldLengths[base + f] ?? 0);
    }
  }

  // Length-prefixed FST & postings payloads
  w.writeVarint(data.fstBytes.length);
  w.writeBytes(data.fstBytes);
  w.writeVarint(data.postingsBytes.length);
  w.writeBytes(data.postingsBytes);

  // Reserve 4 bytes for CRC-32 trailer
  const payloadLen = w.length;
  w.writeU32(0);
  const out = w.toUint8Array();
  new DataView(out.buffer).setUint32(
    payloadLen,
    crc32(out, 0, payloadLen),
    true,
  );
  return out;
}

export function decodeSnapshot(bytes: Uint8Array): SnapshotData {
  if (bytes.length < HEADER_SIZE + TRAILER_SIZE) {
    throw new Error("Invalid saraban index: buffer too short");
  }
  for (let i = 0; i < MAGIC.length; i++) {
    if (bytes[i] !== MAGIC[i]) {
      throw new Error("Invalid saraban index: unrecognized magic header");
    }
  }

  const payloadEnd = bytes.length - TRAILER_SIZE;
  const r = new ByteReader(bytes, 4, payloadEnd);
  const version = r.readU16();
  if (version !== FORMAT_VERSION) {
    throw new Error(`Unsupported saraban index format version: ${version}`);
  }
  const flags = r.readU16();
  if ((flags & ~KNOWN_FLAGS_MASK) !== 0) {
    throw new Error(`Unsupported saraban index flags: 0x${flags.toString(16)}`);
  }

  // Verify CRC-32 checksum before allocating or decoding payload
  const expectedCrc = new DataView(
    bytes.buffer,
    bytes.byteOffset + payloadEnd,
    4,
  ).getUint32(0, true);
  const actualCrc = crc32(bytes, 0, payloadEnd);
  if (actualCrc !== expectedCrc) {
    throw new Error(
      `Invalid saraban index: checksum mismatch (expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)})`,
    );
  }

  const docCount = r.readU32();
  const termCount = r.readU32();
  const fieldCount = r.readU16();
  const k1 = r.readF32();
  const b = r.readF32();

  if (fieldCount === 0) {
    throw new Error("Invalid saraban index: fieldCount must be >= 1");
  }
  if (!Number.isFinite(k1) || k1 < 0) {
    throw new Error(`Invalid saraban index: invalid BM25 k1 (${k1})`);
  }
  if (!Number.isFinite(b) || b < 0 || b > 1) {
    throw new Error(`Invalid saraban index: invalid BM25 b (${b})`);
  }
  if (fieldCount * 9 > payloadEnd - r.pos) {
    throw new Error(
      "Invalid saraban index: fieldCount exceeds metadata section size",
    );
  }

  // Metadata
  const fields: string[] = new Array(fieldCount);
  const seenFields = new Set<string>();
  const boosts = new Float32Array(fieldCount);
  const avgFieldLengths = new Float32Array(fieldCount);
  for (let f = 0; f < fieldCount; f++) {
    const fieldName = r.readString();
    if (fieldName.length === 0 || seenFields.has(fieldName)) {
      throw new Error(
        `Invalid saraban index: invalid field name "${fieldName}"`,
      );
    }
    seenFields.add(fieldName);
    fields[f] = fieldName;
    const boostVal = r.readF32();
    const avgVal = r.readF32();
    if (!Number.isFinite(boostVal) || boostVal < 0) {
      throw new Error("Invalid saraban index: invalid field boost");
    }
    if (!Number.isFinite(avgVal) || avgVal < 0) {
      throw new Error("Invalid saraban index: invalid avgFieldLength");
    }
    boosts[f] = boostVal;
    avgFieldLengths[f] = avgVal;
  }

  // Text config
  const minTokenLength = r.readVarint();
  const maxTokenLength = r.readVarint();
  const segmenterFingerprint = r.readU32();
  const normalizerVersion = r.readVarint();
  if (
    (flags & FLAG_CUSTOM_NORMALIZE) === 0 &&
    normalizerVersion !== BUILTIN_NORMALIZER_VERSION
  ) {
    throw new Error(
      `Unsupported saraban normalizer version: ${normalizerVersion} (expected ${BUILTIN_NORMALIZER_VERSION})`,
    );
  }
  const stopwordCount = r.readVarint();
  if (stopwordCount > payloadEnd - r.pos) {
    throw new Error(
      "Invalid saraban index: stopwordCount exceeds section size",
    );
  }
  const stopwords: string[] = new Array(stopwordCount);
  for (let i = 0; i < stopwordCount; i++) stopwords[i] = r.readString();

  // Document table (sanity-check before allocating)
  if (docCount * (1 + fieldCount) > payloadEnd - r.pos) {
    throw new Error(
      "Invalid saraban index: docCount exceeds document table size",
    );
  }
  const docIds: string[] = new Array(docCount);
  const fieldLengths = new Uint32Array(docCount * fieldCount);
  for (let d = 0; d < docCount; d++) {
    docIds[d] = r.readString();
    const base = d * fieldCount;
    for (let f = 0; f < fieldCount; f++) {
      fieldLengths[base + f] = r.readVarint();
    }
  }

  // Zero-copy views for FST and compressed posting lists
  const fstBytes = r.readSubarray(r.readVarint());
  const postingsBytes = r.readSubarray(r.readVarint());

  if (r.pos !== payloadEnd) {
    throw new Error("Invalid saraban index: trailing bytes in snapshot");
  }

  return {
    flags,
    docCount,
    termCount,
    fields,
    boosts,
    avgFieldLengths,
    k1,
    b,
    minTokenLength,
    maxTokenLength,
    segmenterFingerprint,
    normalizerVersion,
    stopwords,
    docIds,
    fieldLengths,
    fstBytes,
    postingsBytes,
  };
}
