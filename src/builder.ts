import {
  decodeSnapshot,
  encodeSnapshot,
  FLAG_CUSTOM_NORMALIZE,
  FLAG_CUSTOM_TOKENIZE,
} from "./format.js";
import { compareCodePoints, FstBuilder } from "./fst.js";
import {
  appendPosting,
  createTermPostingBuffer,
  flushTermPostings,
  type TermPostingBuffer,
} from "./postings.js";
import { SearchIndex } from "./search.js";
import {
  BUILTIN_NORMALIZER_VERSION,
  computeSegmenterFingerprint,
  createTextPipeline,
  hasLoneSurrogate,
  type TextPipeline,
  toCodePoints,
} from "./text.js";
import type { DocumentInput, IndexOptions } from "./types.js";
import { ByteWriter } from "./varint.js";

const DEFAULT_K1 = 1.2;
const DEFAULT_B = 0.75;

/**
 * Builder for constructing an immutable FST-backed SearchIndex.
 */
export class IndexBuilder<TField extends string = string> {
  private readonly fields: readonly TField[];
  private readonly boosts: Float32Array;
  private readonly k1: number;
  private readonly b: number;
  private readonly pipeline: TextPipeline;

  private readonly docIds: string[] = [];
  private readonly seenIds = new Set<string>();
  private fieldLengthBuf: Uint32Array;
  private fieldLengthLen = 0;
  private readonly fieldTotalLengths: Float64Array;
  private readonly fieldDocCounts: Uint32Array;
  private readonly inverted = new Map<string, TermPostingBuffer>();

  constructor(options: IndexOptions<TField>) {
    if (options.fields.length === 0) {
      throw new Error("IndexOptions.fields must contain at least one field");
    }
    const uniqueFields = new Set<string>();
    for (const f of options.fields) {
      if (typeof f !== "string" || f.length === 0) {
        throw new Error("IndexOptions.fields must contain non-empty names");
      }
      if (uniqueFields.has(f)) {
        throw new Error("IndexOptions.fields must not contain duplicate names");
      }
      uniqueFields.add(f);
    }

    this.fields = options.fields.slice();
    this.boosts = new Float32Array(this.fields.length);
    const boostMap = options.boost as
      | Readonly<Record<string, number | undefined>>
      | undefined;

    if (boostMap !== undefined) {
      for (const fname of Object.keys(boostMap)) {
        if (!uniqueFields.has(fname)) {
          throw new Error(`Unknown field in IndexOptions.boost: "${fname}"`);
        }
      }
    }

    // Own entries only: a field may be named "constructor" or "toString"
    const ownBoosts = new Map(Object.entries(boostMap ?? {}));
    for (let i = 0; i < this.fields.length; i++) {
      const fname = this.fields[i] ?? "";
      const boost = ownBoosts.get(fname) ?? 1;
      if (!Number.isFinite(boost) || boost < 0) {
        throw new RangeError(`Field boost for "${fname}" must be >= 0`);
      }
      this.boosts[i] = boost;
    }

    this.k1 = options.bm25?.k1 ?? DEFAULT_K1;
    this.b = options.bm25?.b ?? DEFAULT_B;
    if (!Number.isFinite(this.k1) || this.k1 < 0) {
      throw new RangeError(`BM25 k1 must be >= 0, got ${this.k1}`);
    }
    if (!Number.isFinite(this.b) || this.b < 0 || this.b > 1) {
      throw new RangeError(`BM25 b must be in [0, 1], got ${this.b}`);
    }

    this.fieldLengthBuf = new Uint32Array(
      Math.max(64, this.fields.length * 64),
    );
    this.fieldTotalLengths = new Float64Array(this.fields.length);
    this.fieldDocCounts = new Uint32Array(this.fields.length);
    this.pipeline = createTextPipeline({
      stopwords: options.stopwords,
      minTokenLength: options.minTokenLength,
      maxTokenLength: options.maxTokenLength,
      normalize: options.normalize,
      tokenize: options.tokenize,
    });
  }

  private pushFieldLength(len: number): void {
    if (this.fieldLengthLen >= this.fieldLengthBuf.length) {
      const next = new Uint32Array(this.fieldLengthBuf.length * 2);
      next.set(this.fieldLengthBuf);
      this.fieldLengthBuf = next;
    }
    this.fieldLengthBuf[this.fieldLengthLen++] = len;
  }

  /**
   * Add a single document to the index builder.
   * Atomic: if normalization or tokenization throws, builder state is left unchanged.
   */
  add<TDoc extends DocumentInput<TField>>(doc: TDoc): this {
    if (typeof doc.id !== "string" || doc.id.length === 0) {
      throw new Error("Document must have a non-empty string id");
    }
    if (hasLoneSurrogate(doc.id)) {
      throw new Error(
        "Document id must not contain unpaired UTF-16 surrogates",
      );
    }
    if (this.seenIds.has(doc.id)) {
      throw new Error(`Duplicate document id: "${doc.id}"`);
    }

    const fieldCount = this.fields.length;
    const record = doc as Record<string, unknown>;
    const localLengths = new Uint32Array(fieldCount);
    const docTerms = new Map<string, number[]>();

    // Phase 1: Analyze all fields into local buffers (may throw on custom pipelines)
    for (let f = 0; f < fieldCount; f++) {
      const fname = this.fields[f];
      if (fname === undefined) continue;
      const rawVal = record[fname];
      const fieldTf = new Map<string, number>();
      let tokCount = 0;

      const values =
        typeof rawVal === "string"
          ? [rawVal]
          : Array.isArray(rawVal)
            ? rawVal
            : [];
      for (const item of values) {
        if (typeof item !== "string") continue;
        for (const tok of this.pipeline.analyze(item)) {
          fieldTf.set(tok, (fieldTf.get(tok) ?? 0) + 1);
          tokCount++;
        }
      }

      localLengths[f] = tokCount;
      for (const [term, tf] of fieldTf) {
        let entries = docTerms.get(term);
        if (entries === undefined) {
          entries = [];
          docTerms.set(term, entries);
        }
        entries.push(f, tf);
      }
    }

    // Phase 2: Commit atomically (non-throwing)
    const docId = this.docIds.length;
    this.seenIds.add(doc.id);
    this.docIds.push(doc.id);

    for (let f = 0; f < fieldCount; f++) {
      const len = localLengths[f] ?? 0;
      this.pushFieldLength(len);
      if (len > 0) {
        this.fieldTotalLengths[f] = (this.fieldTotalLengths[f] ?? 0) + len;
        this.fieldDocCounts[f] = (this.fieldDocCounts[f] ?? 0) + 1;
      }
    }

    for (const [term, fieldPairs] of docTerms) {
      let tb = this.inverted.get(term);
      if (tb === undefined) {
        tb = createTermPostingBuffer();
        this.inverted.set(term, tb);
      }
      appendPosting(tb, docId, fieldPairs, fieldCount);
    }

    return this;
  }

  addAll<TDoc extends DocumentInput<TField>>(docs: Iterable<TDoc>): this {
    for (const doc of docs) this.add(doc);
    return this;
  }

  /**
   * Compile all added documents into a compact, immutable FST-backed SearchIndex.
   */
  build(): SearchIndex<TField> {
    const docCount = this.docIds.length;
    const fieldCount = this.fields.length;

    const avgFieldLengths = new Float32Array(fieldCount);
    for (let f = 0; f < fieldCount; f++) {
      const nonEmptyDocs = this.fieldDocCounts[f] ?? 0;
      avgFieldLengths[f] =
        nonEmptyDocs > 0 ? (this.fieldTotalLengths[f] ?? 0) / nonEmptyDocs : 0;
    }

    const sortedTerms: Array<{ cps: number[]; buffer: TermPostingBuffer }> = [];
    let estimatedPostingsBytes = 1024;
    for (const [term, buffer] of this.inverted) {
      sortedTerms.push({ cps: toCodePoints(term), buffer });
      estimatedPostingsBytes += buffer.len + 4;
    }
    sortedTerms.sort((a, bTerm) => compareCodePoints(a.cps, bTerm.cps));

    const postingsWriter = new ByteWriter(estimatedPostingsBytes);
    const fstBuilder = new FstBuilder();
    for (const entry of sortedTerms) {
      fstBuilder.insertCodePoints(
        entry.cps,
        flushTermPostings(postingsWriter, entry.buffer),
      );
    }

    const flags =
      (this.pipeline.hasCustomNormalize ? FLAG_CUSTOM_NORMALIZE : 0) |
      (this.pipeline.hasCustomTokenize ? FLAG_CUSTOM_TOKENIZE : 0);

    const rawBytes = encodeSnapshot({
      flags,
      docCount,
      termCount: sortedTerms.length,
      fields: this.fields,
      boosts: this.boosts,
      avgFieldLengths,
      k1: this.k1,
      b: this.b,
      minTokenLength: this.pipeline.minTokenLength,
      maxTokenLength: this.pipeline.maxTokenLength,
      segmenterFingerprint: this.pipeline.hasCustomTokenize
        ? 0
        : computeSegmenterFingerprint(),
      normalizerVersion: this.pipeline.hasCustomNormalize
        ? 0
        : BUILTIN_NORMALIZER_VERSION,
      stopwords: this.pipeline.stopwords,
      docIds: this.docIds.slice(),
      fieldLengths: this.fieldLengthBuf.subarray(0, this.fieldLengthLen),
      fstBytes: fstBuilder.finish(),
      postingsBytes: postingsWriter.toUint8Array(),
    });

    return new SearchIndex<TField>(
      rawBytes,
      decodeSnapshot(rawBytes),
      this.pipeline,
      true,
    );
  }
}

/**
 * Create a new IndexBuilder to index documents and compile a SearchIndex.
 */
export function createIndex<const TField extends string = string>(
  options: IndexOptions<TField>,
): IndexBuilder<TField> {
  return new IndexBuilder<TField>(options);
}
