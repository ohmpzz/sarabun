let textEncoder: TextEncoder | undefined;
let textDecoder: TextDecoder | undefined;
let crc32Table: Uint32Array | undefined;

export function utf8Encode(str: string): Uint8Array {
  textEncoder ??= new TextEncoder();
  return textEncoder.encode(str);
}

function utf8Decode(bytes: Uint8Array): string {
  textDecoder ??= new TextDecoder("utf-8", { ignoreBOM: true });
  return textDecoder.decode(bytes);
}

/**
 * Compute standard IEEE 802.3 CRC-32 over `bytes[start..end)`.
 */
export function crc32(
  bytes: Uint8Array,
  start = 0,
  end = bytes.length,
): number {
  if (crc32Table === undefined) {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      table[i] = c >>> 0;
    }
    crc32Table = table;
  }
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) {
    crc = (crc32Table[(crc ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Encode a non-negative safe integer in unsigned LEB128 varint format into `buf` at `pos`.
 * Caller must ensure `pos + 9 <= buf.length`. Returns the updated cursor position.
 */
export function writeVarintBytes(
  buf: Uint8Array,
  pos: number,
  value: number,
): number {
  if (value < 0 || !Number.isSafeInteger(value)) {
    throw new RangeError(
      `Varint expects a non-negative safe integer, got ${value}`,
    );
  }
  let v = value;
  let p = pos;
  if (v <= 0x7fffffff) {
    while (v >= 0x80) {
      buf[p++] = (v & 0x7f) | 0x80;
      v >>>= 7;
    }
  } else {
    while (v >= 0x80) {
      buf[p++] = (v % 128) | 0x80;
      v = Math.floor(v / 128);
    }
  }
  buf[p++] = v;
  return p;
}

/**
 * Growable binary buffer writer backed by a single Uint8Array.
 */
export class ByteWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialCapacity = 1024) {
    this.buf = new Uint8Array(Math.max(64, initialCapacity));
    this.view = new DataView(this.buf.buffer);
  }

  get length(): number {
    return this.pos;
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < needed) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  writeU8(value: number): void {
    this.ensure(1);
    this.buf[this.pos++] = value & 0xff;
  }

  writeU16(value: number): void {
    this.ensure(2);
    this.view.setUint16(this.pos, value, true);
    this.pos += 2;
  }

  writeU32(value: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, value >>> 0, true);
    this.pos += 4;
  }

  writeF32(value: number): void {
    this.ensure(4);
    this.view.setFloat32(this.pos, value, true);
    this.pos += 4;
  }

  writeBytes(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.length;
  }

  writeString(str: string): void {
    const encoded = utf8Encode(str);
    this.writeVarint(encoded.length);
    this.writeBytes(encoded);
  }

  writeVarint(value: number): void {
    this.ensure(9);
    this.pos = writeVarintBytes(this.buf, this.pos, value);
  }

  /**
   * Return an exact-sized copy of written bytes.
   */
  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

/**
 * Stateful cursor for reading binary data from a Uint8Array with zero allocations
 * and strict end-of-section bounds checking.
 */
export class ByteReader {
  readonly buf: Uint8Array;
  readonly end: number;
  private readonly view: DataView;
  pos: number;

  constructor(buf: Uint8Array, offset = 0, end = buf.length) {
    if (offset < 0 || end < offset || end > buf.length) {
      throw new RangeError(
        `Invalid ByteReader bounds [${offset}, ${end}) for buffer of length ${buf.length}`,
      );
    }
    this.buf = buf;
    this.end = end;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.pos = offset;
  }

  private assertBytes(n: number, label: string): void {
    if (n > this.end - this.pos) {
      throw new RangeError(`Unexpected end of buffer while reading ${label}`);
    }
  }

  readU8(): number {
    this.assertBytes(1, "u8");
    return this.buf[this.pos++] ?? 0;
  }

  readU16(): number {
    this.assertBytes(2, "u16");
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  readU32(): number {
    this.assertBytes(4, "u32");
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readF32(): number {
    this.assertBytes(4, "f32");
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readSubarray(len: number): Uint8Array {
    this.assertBytes(len, `slice(${len})`);
    const slice = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return slice;
  }

  readString(): string {
    return utf8Decode(this.readSubarray(this.readVarint()));
  }

  readVarint(): number {
    const { buf, end } = this;
    let p = this.pos;
    if (p >= end) {
      throw new RangeError("Unexpected end of buffer while reading varint");
    }
    const b0 = buf[p++] ?? 0;
    if (b0 < 0x80) {
      this.pos = p;
      return b0;
    }

    let result = b0 & 0x7f;
    let shift = 7;
    while (shift < 28) {
      if (p >= end) {
        throw new RangeError("Unexpected end of buffer while reading varint");
      }
      const b = buf[p++] ?? 0;
      result |= (b & 0x7f) << shift;
      if (b < 0x80) {
        this.pos = p;
        return result >>> 0;
      }
      shift += 7;
    }

    // Fallback for > 28 bits (up to 53-bit safe integers, max 8 LEB128 bytes total)
    let multiplier = 268435456; // 2^28
    for (let extra = 0; extra < 4; extra++) {
      if (p >= end) {
        throw new RangeError("Unexpected end of buffer while reading varint");
      }
      const b = buf[p++] ?? 0;
      result += (b & 0x7f) * multiplier;
      if (result > Number.MAX_SAFE_INTEGER) {
        throw new RangeError("Varint exceeds MAX_SAFE_INTEGER");
      }
      if (b < 0x80) {
        this.pos = p;
        return result;
      }
      multiplier *= 128;
    }

    throw new RangeError("Varint exceeds maximum encoded byte length");
  }
}
