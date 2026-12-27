import type { StepBudget } from "./fst.js";
import { ByteReader, type ByteWriter, writeVarintBytes } from "./varint.js";

/**
 * Compact per-term posting accumulator encoding Delta+Varint directly into a growable Uint8Array.
 */
export interface TermPostingBuffer {
  df: number;
  lastDocId: number;
  buf: Uint8Array;
  len: number;
}

export interface PostingScanOptions {
  readonly docCount?: number;
  readonly budget?: StepBudget;
  readonly maxDocId?: number | undefined;
}

export function createTermPostingBuffer(): TermPostingBuffer {
  return { df: 0, lastDocId: 0, buf: new Uint8Array(8), len: 0 };
}

function writeVarintInto(tb: TermPostingBuffer, value: number): void {
  if (tb.len + 9 > tb.buf.length) {
    let nextCap = tb.buf.length * 2;
    while (nextCap < tb.len + 9) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(tb.buf.subarray(0, tb.len));
    tb.buf = next;
  }
  tb.len = writeVarintBytes(tb.buf, tb.len, value);
}

/**
 * Append a single document's postings for a term into its Delta+Varint buffer.
 * `fieldPairs` is a flat array `[fieldIdx0, tf0, ...]` sorted by `fieldIdx` ascending.
 */
export function appendPosting(
  tb: TermPostingBuffer,
  docId: number,
  fieldPairs: readonly number[],
  fieldCount: number,
): void {
  writeVarintInto(tb, docId - tb.lastDocId);
  tb.lastDocId = docId;
  tb.df++;

  if (fieldCount === 1) {
    writeVarintInto(tb, fieldPairs[1] ?? 0);
  } else if (fieldCount <= 32) {
    let mask = 0;
    for (let i = 0; i < fieldPairs.length; i += 2) {
      mask |= 1 << (fieldPairs[i] ?? 0);
    }
    writeVarintInto(tb, mask >>> 0);
    for (let i = 1; i < fieldPairs.length; i += 2) {
      writeVarintInto(tb, fieldPairs[i] ?? 0);
    }
  } else {
    writeVarintInto(tb, fieldPairs.length >>> 1);
    for (const val of fieldPairs) writeVarintInto(tb, val);
  }
}

export function flushTermPostings(
  writer: ByteWriter,
  tb: TermPostingBuffer,
): number {
  const startOffset = writer.length;
  writer.writeVarint(tb.df);
  writer.writeBytes(tb.buf.subarray(0, tb.len));
  return startOffset;
}

export function readPostingDf(
  postingsBuf: Uint8Array,
  offset: number,
  docCount?: number,
): number {
  const df = new ByteReader(postingsBuf, offset).readVarint();
  if (docCount !== undefined && df > docCount) {
    throw new RangeError(
      `Corrupted saraban index: posting df (${df}) exceeds documentCount (${docCount})`,
    );
  }
  return df;
}

/**
 * Iterate over every `(docId, fieldIdx, tf)` entry in a compressed posting list
 * directly from `postingsBuf` without allocating intermediate posting objects.
 */
export function forEachPosting(
  postingsBuf: Uint8Array,
  offset: number,
  fieldCount: number,
  onFieldTf: (docId: number, fieldIdx: number, tf: number) => void,
  options?: PostingScanOptions,
): number {
  const reader = new ByteReader(postingsBuf, offset);
  const df = reader.readVarint();
  const docCount = options?.docCount;
  const budget = options?.budget;
  const maxDocId = options?.maxDocId;

  if (docCount !== undefined && df > docCount) {
    throw new RangeError(
      `Corrupted saraban index: posting df (${df}) exceeds documentCount (${docCount})`,
    );
  }

  let docId = 0;
  for (let i = 0; i < df; i++) {
    if (budget !== undefined) {
      if (budget.remaining <= 0) break;
      budget.remaining--;
    }
    const delta = reader.readVarint();
    if (i > 0 && delta === 0) {
      throw new RangeError(
        "Corrupted saraban index: non-increasing docId in posting list",
      );
    }
    docId += delta;
    if (docCount !== undefined && docId >= docCount) {
      throw new RangeError(
        `Corrupted saraban index: posting docId (${docId}) out of bounds`,
      );
    }
    if (maxDocId !== undefined && docId > maxDocId) {
      break;
    }

    if (fieldCount === 1) {
      onFieldTf(docId, 0, reader.readVarint());
    } else if (fieldCount <= 32) {
      let mask = reader.readVarint();
      for (let fieldIdx = 0; mask !== 0; mask >>>= 1, fieldIdx++) {
        if ((mask & 1) !== 0) {
          if (fieldIdx >= fieldCount) {
            throw new RangeError(
              `Corrupted saraban index: posting fieldIdx (${fieldIdx}) out of bounds`,
            );
          }
          onFieldTf(docId, fieldIdx, reader.readVarint());
        }
      }
    } else {
      const count = reader.readVarint();
      if (count > fieldCount) {
        throw new RangeError(
          `Corrupted saraban index: posting field count (${count}) exceeds fieldCount (${fieldCount})`,
        );
      }
      for (let j = 0; j < count; j++) {
        const fieldIdx = reader.readVarint();
        if (fieldIdx >= fieldCount) {
          throw new RangeError(
            `Corrupted saraban index: posting fieldIdx (${fieldIdx}) out of bounds`,
          );
        }
        onFieldTf(docId, fieldIdx, reader.readVarint());
      }
    }
  }

  return df;
}
