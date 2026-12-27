import {
  decodeSnapshot,
  FLAG_CUSTOM_NORMALIZE,
  FLAG_CUSTOM_TOKENIZE,
  type SnapshotData,
} from "./format.js";
import { FstReader, type StepBudget } from "./fst.js";
import {
  type FstFuzzyMatch,
  forEachFstLevenshtein,
  intersectFstLevenshtein,
} from "./levenshtein.js";
import { forEachPosting, readPostingDf } from "./postings.js";
import {
  codePointLength,
  computeSegmenterFingerprint,
  containsThai,
  createTextPipeline,
  getWordSegmenter,
  isWordSegment,
  prepareForWordSegmentation,
  sliceCodeUnitsSafe,
  type TextPipeline,
  truncateCodePoints,
} from "./text.js";
import type {
  EditDistanceOption,
  IndexStats,
  LoadIndexOptions,
  SearchHit,
  SearchOptions,
  SuggestHit,
  SuggestOptions,
} from "./types.js";

const DEFAULT_FUZZY_WEIGHT = 0.7;
const DEFAULT_PREFIX_WEIGHT = 0.8;
const EXACT_IDF_BONUS = 0.75;

const MAX_QUERY_LENGTH = 1024;
const MAX_QUERY_TERMS = 32;
const MAX_SEARCH_FST_STEPS = 200_000;
const MAX_SEARCH_POSTINGS = 1_000_000;
const MAX_SUGGEST_FST_STEPS = 200_000;
const MAX_THAI_TAIL_MERGE_SEGMENTS = 4;
// Years, prices, and versions: one changed digit is a different value, not a typo
const NUMERIC_TERM_RE = /^\p{N}[\p{N}.,]*$/u;

interface DocAcc {
  score: number;
  matched: number;
  terms: Set<string>;
}

interface TermDocAcc {
  score: number;
  terms: Set<string>;
}

interface WordSpan {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

interface ResolvedQueryTerm {
  readonly qTerm: string;
  readonly termPrefix: boolean;
  readonly matches: FstFuzzyMatch[];
  readonly dfs: Uint32Array;
  readonly idf: number;
  readonly totalDf: number;
}

function isBetterSuggest(a: SuggestHit, b: SuggestHit): boolean {
  if (a.documentFrequency !== b.documentFrequency) {
    return a.documentFrequency > b.documentFrequency;
  }
  return a.text < b.text;
}

function heapPushTopK(
  heap: SuggestHit[],
  item: SuggestHit,
  maxSize: number,
): void {
  if (heap.length < maxSize) {
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >>> 1;
      const pItem = heap[parent];
      const cItem = heap[i];
      if (pItem === undefined || cItem === undefined) break;
      if (!isBetterSuggest(pItem, cItem)) break;
      heap[parent] = cItem;
      heap[i] = pItem;
      i = parent;
    }
    return;
  }

  const root = heap[0];
  if (root === undefined || !isBetterSuggest(item, root)) return;
  heap[0] = item;
  let i = 0;
  const len = heap.length;
  while (true) {
    const left = i * 2 + 1;
    const right = left + 1;
    let worst = i;
    const worstItem = heap[worst];
    const leftItem = left < len ? heap[left] : undefined;
    if (
      leftItem !== undefined &&
      worstItem !== undefined &&
      isBetterSuggest(worstItem, leftItem)
    ) {
      worst = left;
    }
    const curWorst = heap[worst];
    const rightItem = right < len ? heap[right] : undefined;
    if (
      rightItem !== undefined &&
      curWorst !== undefined &&
      isBetterSuggest(curWorst, rightItem)
    ) {
      worst = right;
    }
    if (worst === i) break;
    const tmp = heap[i];
    const swap = heap[worst];
    if (tmp === undefined || swap === undefined) break;
    heap[i] = swap;
    heap[worst] = tmp;
    i = worst;
  }
}

function resolveEditDistance(
  term: string,
  option: EditDistanceOption,
  isPrefix: boolean,
): 0 | 1 | 2 {
  const len = codePointLength(term);
  if (isPrefix && len <= 2) return 0;
  if (option !== "auto") return option;
  if (NUMERIC_TERM_RE.test(term)) return 0;
  if (containsThai(term)) return len <= 5 ? 0 : len <= 9 ? 1 : 2;
  return len <= 2 ? 0 : len <= 5 ? 1 : 2;
}

function assertNonNegativeInt(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(
      `${name} must be a non-negative integer, got ${value}`,
    );
  }
}

function assertUnitWeight(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`${name} must be a number in [0, 1], got ${value}`);
  }
}

function validateEditDistance(
  value: unknown,
  allowAuto: boolean,
): EditDistanceOption {
  if (value === 0 || value === 1 || value === 2) return value;
  if (allowAuto && value === "auto") return value;
  throw new RangeError(
    `maxEditDistance must be ${allowAuto ? '0, 1, 2, or "auto"' : "0, 1, or 2"}, got ${String(value)}`,
  );
}

/**
 * Immutable, binary-backed full-text search index.
 * Reads FST dictionary and Delta+Varint posting buffers in place from Uint8Array.
 */
export class SearchIndex<TField extends string = string> {
  private readonly rawBytes: Uint8Array;
  private readonly data: SnapshotData;
  private readonly fst: FstReader;
  private readonly fieldIndexMap: ReadonlyMap<string, number>;
  private readonly pipeline: TextPipeline;
  private readonly segmenterMatch: boolean;
  private readonly maxFstDepth: number;

  constructor(
    rawBytes: Uint8Array,
    data: SnapshotData,
    pipeline: TextPipeline,
    segmenterMatch: boolean,
  ) {
    this.rawBytes = rawBytes;
    this.data = data;
    this.fst = new FstReader(data.fstBytes);
    this.fieldIndexMap = new Map(data.fields.map((name, i) => [name, i]));
    this.pipeline = pipeline;
    this.segmenterMatch = segmenterMatch;
    this.maxFstDepth =
      pipeline.maxTokenLength > 0
        ? Math.max(512, pipeline.maxTokenLength + 4)
        : 4096;
  }

  /** Split normalized text into word segments with their offsets. */
  private segmentWords(normalized: string): WordSpan[] {
    const spans: WordSpan[] = [];
    for (const part of getWordSegmenter().segment(
      prepareForWordSegmentation(normalized),
    )) {
      if (isWordSegment(part)) {
        spans.push({
          text: part.segment,
          start: part.index,
          end: part.index + part.segment.length,
        });
      }
    }
    return spans;
  }

  /**
   * Recover a partial Thai word at the end of the input that Intl.Segmenter split
   * mid-word (e.g. "คอมพิ" -> "คอม"|"พิ") by merging the longest run of trailing
   * segments that is a prefix of an indexed term. Mutates `spans`.
   */
  private mergePartialThaiTail(spans: WordSpan[]): void {
    const last = spans[spans.length - 1];
    if (spans.length < 2 || last === undefined || !containsThai(last.text)) {
      return;
    }

    let runStart = spans.length - 1;
    const minStart = Math.max(0, spans.length - MAX_THAI_TAIL_MERGE_SEGMENTS);
    while (runStart > minStart) {
      const prev = spans[runStart - 1];
      const cur = spans[runStart];
      if (
        prev === undefined ||
        cur === undefined ||
        prev.end !== cur.start ||
        !containsThai(prev.text)
      ) {
        break;
      }
      runStart--;
    }

    const maxTokLen = this.pipeline.maxTokenLength;
    for (let i = runStart; i < spans.length - 1; i++) {
      const first = spans[i];
      if (first === undefined) continue;
      const merged = spans
        .slice(i)
        .map((span) => span.text)
        .join("");
      const candidate =
        maxTokLen > 0 ? truncateCodePoints(merged, maxTokLen) : merged;
      if (this.fst.hasPrefix(candidate)) {
        spans.splice(i, spans.length - i, {
          text: candidate,
          start: first.start,
          end: last.end,
        });
        return;
      }
    }
  }

  /**
   * Analyze a query into unique terms. `lastTerm` is the word the user typed last,
   * or `undefined` if the stopword or length filters dropped it.
   */
  private extractQueryTerms(
    query: string,
    prefixOpt: boolean | "last",
  ): { terms: string[]; lastTerm: string | undefined } {
    const normalized = this.pipeline.normalize(
      sliceCodeUnitsSafe(query, MAX_QUERY_LENGTH),
    );
    if (normalized.length === 0) return { terms: [], lastTerm: undefined };

    let rawTokens: string[];
    if (this.pipeline.customTokenize !== undefined) {
      rawTokens = Array.from(this.pipeline.customTokenize(normalized)).filter(
        (tok) => tok.length > 0,
      );
    } else {
      const spans = this.segmentWords(normalized);
      if (prefixOpt !== false) this.mergePartialThaiTail(spans);
      rawTokens = spans.map((span) => span.text);
    }

    const terms = new Set<string>();
    let lastTerm: string | undefined;
    for (const raw of rawTokens) {
      lastTerm = this.pipeline.filterToken(raw);
      if (lastTerm !== undefined && terms.size < MAX_QUERY_TERMS) {
        terms.add(lastTerm);
      }
    }
    return { terms: Array.from(terms), lastTerm };
  }

  /**
   * Search indexed documents with per-field BM25 (shared IDF) and incremental
   * OSA edit-distance matching over the FST.
   */
  search(query: string, options?: SearchOptions<TField>): SearchHit[] {
    const limit = options?.limit ?? 10;
    assertNonNegativeInt("limit", limit);

    const maxEditOpt =
      options?.maxEditDistance !== undefined
        ? validateEditDistance(options.maxEditDistance, true)
        : "auto";

    const prefixOpt = options?.prefix ?? false;
    if (prefixOpt !== true && prefixOpt !== false && prefixOpt !== "last") {
      throw new RangeError(
        `prefix must be true, false, or "last", got ${String(prefixOpt)}`,
      );
    }

    const operator = options?.operator ?? "or";
    if (operator !== "and" && operator !== "or") {
      throw new RangeError(
        `operator must be "and" or "or", got ${String(operator)}`,
      );
    }

    const fuzzyWeightCfg = options?.weights?.fuzzy ?? DEFAULT_FUZZY_WEIGHT;
    const prefixWeightCfg = options?.weights?.prefix ?? DEFAULT_PREFIX_WEIGHT;
    assertUnitWeight("weights.fuzzy", fuzzyWeightCfg);
    assertUnitWeight("weights.prefix", prefixWeightCfg);

    const minScore = options?.minScore ?? 0;
    if (!Number.isFinite(minScore) || minScore < 0) {
      throw new RangeError(`minScore must be >= 0, got ${minScore}`);
    }

    const allowedFields = options?.fields;
    let allowedSet: Set<string> | undefined;
    if (allowedFields !== undefined) {
      allowedSet = new Set();
      for (const fname of allowedFields) {
        if (!this.fieldIndexMap.has(fname)) {
          throw new Error(
            `Unknown field in search options: "${String(fname)}"`,
          );
        }
        allowedSet.add(fname);
      }
    }

    const boostOverrides = options?.boost as
      | Readonly<Record<string, number | undefined>>
      | undefined;
    if (boostOverrides !== undefined) {
      for (const [fname, val] of Object.entries(boostOverrides)) {
        if (!this.fieldIndexMap.has(fname)) {
          throw new Error(`Unknown field in search boost: "${fname}"`);
        }
        if (val !== undefined && (!Number.isFinite(val) || val < 0)) {
          throw new RangeError(`Field boost for "${fname}" must be >= 0`);
        }
      }
    }

    if (limit === 0 || this.data.docCount === 0 || this.fst.isEmpty) return [];

    const { terms: queryTerms, lastTerm } = this.extractQueryTerms(
      query,
      prefixOpt,
    );
    if (queryTerms.length === 0) return [];

    const fieldCount = this.data.fields.length;
    const activeWeights = new Float64Array(fieldCount);
    const ownBoosts = new Map(Object.entries(boostOverrides ?? {}));
    for (let f = 0; f < fieldCount; f++) {
      const fname = this.data.fields[f] ?? "";
      if (allowedSet === undefined || allowedSet.has(fname)) {
        activeWeights[f] = ownBoosts.get(fname) ?? this.data.boosts[f] ?? 1;
      }
    }

    const filter = options?.filter;
    const N = this.data.docCount;
    const {
      k1,
      b,
      avgFieldLengths: avgdl,
      fieldLengths,
      postingsBytes,
    } = this.data;
    const k1Plus1 = k1 + 1;
    const oneMinusB = 1 - b;

    // Phase 1: Look up exact terms first, then allocate per-term FST budgets fairly
    const resolvedTerms: ResolvedQueryTerm[] = [];
    let remainingFstSteps = MAX_SEARCH_FST_STEPS;

    for (let qi = 0; qi < queryTerms.length; qi++) {
      const qTerm = queryTerms[qi];
      if (qTerm === undefined) continue;

      const termPrefix =
        prefixOpt === true || (prefixOpt === "last" && qTerm === lastTerm);
      const maxDist = resolveEditDistance(qTerm, maxEditOpt, termPrefix);
      const exactVal = this.fst.get(qTerm);

      let matches: FstFuzzyMatch[];
      if (maxDist === 0 && !termPrefix) {
        matches =
          exactVal >= 0 ? [{ term: qTerm, value: exactVal, distance: 0 }] : [];
      } else {
        const remainingTerms = queryTerms.length - qi;
        const slice = Math.max(
          1,
          Math.floor(remainingFstSteps / remainingTerms),
        );
        const termBudget: StepBudget = { remaining: slice };
        matches = intersectFstLevenshtein(this.fst, qTerm, {
          maxDistance: maxDist,
          prefix: termPrefix,
          budget: termBudget,
          maxDepth: this.maxFstDepth,
        });
        remainingFstSteps -= slice - termBudget.remaining;

        // Guarantee exact term is never lost to fuzzy/prefix budget exhaustion
        // and place it first so its postings are always scanned first.
        if (exactVal >= 0) {
          const exactIdx = matches.findIndex(
            (m) => m.distance === 0 && m.term === qTerm,
          );
          if (exactIdx < 0) {
            matches.unshift({ term: qTerm, value: exactVal, distance: 0 });
          } else if (exactIdx > 0) {
            const exactMatch = matches[exactIdx];
            if (exactMatch !== undefined) {
              matches.splice(exactIdx, 1);
              matches.unshift(exactMatch);
            }
          }
        }
      }

      if (matches.length === 0) {
        if (operator === "and") return [];
        continue;
      }

      // Compute one shared IDF per query term so typos/prefixes cannot outscore exact hits
      let exactDf = 0;
      let maxDf = 0;
      let totalDf = 0;
      const dfs = new Uint32Array(matches.length);
      for (let mi = 0; mi < matches.length; mi++) {
        const m = matches[mi];
        if (m === undefined) continue;
        const df = readPostingDf(postingsBytes, m.value, N);
        dfs[mi] = df;
        totalDf += df;
        if (df > maxDf) maxDf = df;
        if (m.distance === 0 && m.term === qTerm) exactDf = df;
      }

      if (maxDf === 0) {
        if (operator === "and") return [];
        continue;
      }

      const sharedDf = exactDf > 0 ? exactDf : maxDf;
      const idf = Math.log(1 + (N - sharedDf + 0.5) / (sharedDf + 0.5));
      resolvedTerms.push({ qTerm, termPrefix, matches, dfs, idf, totalDf });
    }

    if (resolvedTerms.length === 0) return [];

    // Phase 2: Process rarest terms first so AND queries narrow candidates early
    // and common words cannot starve rare words of posting budget.
    resolvedTerms.sort((a, bTerm) => a.totalDf - bTerm.totalDf);

    let remainingPostings = MAX_SEARCH_POSTINGS;
    const docs = new Map<number, DocAcc>();
    let maxActiveDocId: number | undefined;

    for (let ti = 0; ti < resolvedTerms.length; ti++) {
      const rt = resolvedTerms[ti];
      if (rt === undefined) continue;

      const { qTerm, termPrefix, matches, dfs, idf } = rt;
      const remainingTerms = resolvedTerms.length - ti;
      const slice = Math.max(1, Math.floor(remainingPostings / remainingTerms));
      const termPostingBudget: StepBudget = { remaining: slice };
      const perTerm = new Map<number, TermDocAcc>();
      const restrictToExisting = operator === "and" && ti > 0;

      for (let mi = 0; mi < matches.length; mi++) {
        if (termPostingBudget.remaining <= 0) break;
        const m = matches[mi];
        if (m === undefined || (dfs[mi] ?? 0) === 0) continue;

        const fuzzyWeight =
          m.distance === 0
            ? 1
            : m.distance === 1
              ? fuzzyWeightCfg
              : fuzzyWeightCfg * fuzzyWeightCfg;
        const isExact = m.distance === 0 && m.term === qTerm;
        const prefixWeight =
          termPrefix && m.term !== qTerm ? prefixWeightCfg : 1;
        const termScale = idf * fuzzyWeight * prefixWeight;
        if (termScale <= 0) continue;

        let currentDoc = -1;
        let currentDocScore = 0;
        let maxExactWeight = 0;
        const flushDoc = (): void => {
          if (currentDoc < 0 || currentDocScore <= 0) return;
          if (restrictToExisting && !docs.has(currentDoc)) return;
          const totalScore =
            isExact && maxExactWeight > 0
              ? currentDocScore + maxExactWeight * idf * EXACT_IDF_BONUS
              : currentDocScore;
          const acc = perTerm.get(currentDoc);
          if (acc === undefined) {
            perTerm.set(currentDoc, {
              score: totalScore,
              terms: new Set([m.term]),
            });
          } else {
            if (totalScore > acc.score) acc.score = totalScore;
            acc.terms.add(m.term);
          }
        };

        forEachPosting(
          postingsBytes,
          m.value,
          fieldCount,
          (docId, fieldIdx, tf) => {
            if (docId !== currentDoc) {
              flushDoc();
              currentDoc = docId;
              currentDocScore = 0;
              maxExactWeight = 0;
            }
            if (restrictToExisting && !docs.has(docId)) return;
            const w = activeWeights[fieldIdx] ?? 0;
            if (w <= 0) return;
            if (isExact && w > maxExactWeight) maxExactWeight = w;
            const avg = avgdl[fieldIdx] ?? 1;
            const dl = fieldLengths[docId * fieldCount + fieldIdx] ?? 0;
            const norm = avg > 0 ? oneMinusB + b * (dl / avg) : 1;
            currentDocScore +=
              (w * termScale * tf * k1Plus1) / (tf + k1 * norm);
          },
          {
            docCount: N,
            budget: termPostingBudget,
            maxDocId: restrictToExisting ? maxActiveDocId : undefined,
          },
        );
        flushDoc();
      }

      remainingPostings -= slice - termPostingBudget.remaining;

      if (perTerm.size === 0) {
        if (operator === "and") return [];
        continue;
      }

      if (restrictToExisting) {
        let nextMaxDocId = -1;
        for (const [docId, dAcc] of docs) {
          const tAcc = perTerm.get(docId);
          if (tAcc === undefined) {
            docs.delete(docId);
          } else {
            dAcc.score += tAcc.score;
            dAcc.matched++;
            for (const termName of tAcc.terms) dAcc.terms.add(termName);
            if (docId > nextMaxDocId) nextMaxDocId = docId;
          }
        }
        if (docs.size === 0) return [];
        maxActiveDocId = nextMaxDocId;
      } else {
        let nextMaxDocId = -1;
        for (const [docId, tAcc] of perTerm) {
          const dAcc = docs.get(docId);
          if (dAcc === undefined) {
            docs.set(docId, {
              score: tAcc.score,
              matched: 1,
              terms: tAcc.terms,
            });
          } else {
            dAcc.score += tAcc.score;
            dAcc.matched++;
            for (const termName of tAcc.terms) dAcc.terms.add(termName);
          }
          if (docId > nextMaxDocId) nextMaxDocId = docId;
        }
        if (operator === "and") maxActiveDocId = nextMaxDocId;
      }
    }

    const requiredMatches = operator === "and" ? resolvedTerms.length : 1;
    const ranked: SearchHit[] = [];

    for (const [docId, dAcc] of docs) {
      if (dAcc.matched < requiredMatches || dAcc.score < minScore) continue;
      const id = this.data.docIds[docId];
      if (id === undefined || (filter !== undefined && !filter(id))) continue;
      ranked.push({ id, score: dAcc.score, terms: Array.from(dAcc.terms) });
    }

    ranked.sort((a, bHit) => {
      if (bHit.score !== a.score) return bHit.score - a.score;
      return a.id < bHit.id ? -1 : a.id > bHit.id ? 1 : 0;
    });

    return ranked.slice(0, limit);
  }

  private suggestSingleToken(
    rawToken: string,
    maxDistance: 0 | 1 | 2,
    limit: number,
    budget: StepBudget,
  ): SuggestHit[] {
    if (rawToken.length === 0 || limit <= 0 || budget.remaining <= 0) return [];

    const maxTokLen = this.pipeline.maxTokenLength;
    const token =
      maxTokLen > 0 ? truncateCodePoints(rawToken, maxTokLen) : rawToken;
    const effectiveMaxDist: 0 | 1 | 2 =
      codePointLength(token) <= 2 ? 0 : maxDistance;

    const { postingsBytes, docCount } = this.data;
    const selected = new Set<string>();
    const out: SuggestHit[] = [];

    for (let dist = 0; dist <= effectiveMaxDist && out.length < limit; dist++) {
      if (budget.remaining <= 0) break;
      const need = limit - out.length;
      const heap: SuggestHit[] = [];

      forEachFstLevenshtein(
        this.fst,
        token,
        {
          maxDistance: dist as 0 | 1 | 2,
          minDistance: dist,
          prefix: true,
          budget,
          maxDepth: this.maxFstDepth,
        },
        (term, value, distance) => {
          if (selected.has(term)) return true;
          const documentFrequency = readPostingDf(
            postingsBytes,
            value,
            docCount,
          );
          heapPushTopK(heap, { text: term, documentFrequency, distance }, need);
          return true;
        },
      );

      heap.sort((a, b) =>
        b.documentFrequency !== a.documentFrequency
          ? b.documentFrequency - a.documentFrequency
          : a.text < b.text
            ? -1
            : a.text > b.text
              ? 1
              : 0,
      );

      for (const hit of heap) {
        selected.add(hit.text);
        out.push(hit);
      }
    }

    return out;
  }

  /**
   * Suggest indexed terms or phrase completions matching a prefix (optionally fuzzy),
   * ranked by `(distance asc, documentFrequency desc, text asc)`.
   */
  suggest(prefix: string, options?: SuggestOptions): SuggestHit[] {
    const limit = options?.limit ?? 10;
    assertNonNegativeInt("limit", limit);

    const maxDistance = (
      options?.maxEditDistance !== undefined
        ? validateEditDistance(options.maxEditDistance, false)
        : 0
    ) as 0 | 1 | 2;

    if (limit === 0 || this.fst.isEmpty) return [];

    const trimmed = this.pipeline
      .normalize(sliceCodeUnitsSafe(prefix, MAX_QUERY_LENGTH))
      .trim();
    if (trimmed.length === 0) return [];

    const budget: StepBudget = { remaining: MAX_SUGGEST_FST_STEPS };

    if (!/\s/.test(trimmed)) {
      const direct = this.suggestSingleToken(
        trimmed,
        maxDistance,
        limit,
        budget,
      );
      if (direct.length > 0) return direct;
    }

    let lastIndex = -1;
    let lastToken = "";
    if (!this.pipeline.hasCustomTokenize) {
      const spans = this.segmentWords(trimmed);
      this.mergePartialThaiTail(spans);
      const last = spans[spans.length - 1];
      if (last !== undefined) {
        lastIndex = last.start;
        lastToken = last.text;
      }
    } else {
      const match = /\S+$/.exec(trimmed);
      if (match !== null) {
        lastIndex = match.index;
        lastToken = match[0];
      }
    }

    if (lastIndex <= 0 || lastToken.length === 0) return [];

    const lead = trimmed.slice(0, lastIndex);
    return this.suggestSingleToken(lastToken, maxDistance, limit, budget).map(
      (c) => ({ ...c, text: lead + c.text }),
    );
  }

  hasTerm(term: string): boolean {
    const normalized = this.pipeline.normalize(
      sliceCodeUnitsSafe(term, MAX_QUERY_LENGTH),
    );
    const maxLen = this.pipeline.maxTokenLength;
    const token =
      maxLen > 0 ? truncateCodePoints(normalized, maxLen) : normalized;
    return token.length > 0 && this.fst.get(token) >= 0;
  }

  stats(): IndexStats {
    return {
      documentCount: this.data.docCount,
      termCount: this.data.termCount,
      fields: this.data.fields.slice(),
      byteLength: this.rawBytes.byteLength,
      fstByteLength: this.data.fstBytes.byteLength,
      postingsByteLength: this.data.postingsBytes.byteLength,
      segmenterMatch: this.segmenterMatch,
    };
  }

  /**
   * Export the complete immutable search index as a standalone binary `Uint8Array<ArrayBuffer>` copy.
   */
  toBytes(): Uint8Array<ArrayBuffer> {
    return new Uint8Array(this.rawBytes);
  }
}

/**
 * Load a previously serialized binary index (`index.toBytes()`).
 * Accepts a `Uint8Array` (including Node.js `Buffer`) or `ArrayBuffer`, copies it into
 * an independent `Uint8Array`, and reads the FST and posting lists in place from that buffer.
 */
export function loadIndex<const TField extends string = string>(
  bytes: Uint8Array | ArrayBuffer,
  options?: LoadIndexOptions<TField>,
): SearchIndex<TField> {
  const onMismatch = options?.onSegmenterMismatch ?? "warn";
  if (
    onMismatch !== "ignore" &&
    onMismatch !== "warn" &&
    onMismatch !== "throw"
  ) {
    throw new RangeError(
      `onSegmenterMismatch must be "ignore", "warn", or "throw", got ${String(onMismatch)}`,
    );
  }

  const copy =
    bytes instanceof ArrayBuffer
      ? new Uint8Array(bytes.slice(0))
      : new Uint8Array(bytes);
  const data = decodeSnapshot(copy);

  if (options?.fields !== undefined) {
    const expected = new Set<string>(options.fields);
    const actual = new Set<string>(data.fields);
    if (
      expected.size !== actual.size ||
      !Array.from(expected).every((f) => actual.has(f))
    ) {
      throw new Error(
        `Loaded saraban index fields [${data.fields.join(", ")}] do not match expected fields [${options.fields.join(", ")}]`,
      );
    }
  }

  if (
    (data.flags & FLAG_CUSTOM_NORMALIZE) !== 0 &&
    options?.normalize === undefined
  ) {
    throw new Error(
      "This saraban index was built with a custom normalize function; pass options.normalize to loadIndex()",
    );
  }
  if (
    (data.flags & FLAG_CUSTOM_NORMALIZE) === 0 &&
    options?.normalize !== undefined
  ) {
    console.warn(
      "saraban: options.normalize was passed to loadIndex(), but this index was built with the built-in normalizer; queries may not match indexed terms.",
    );
  }
  if (
    (data.flags & FLAG_CUSTOM_TOKENIZE) !== 0 &&
    options?.tokenize === undefined
  ) {
    throw new Error(
      "This saraban index was built with a custom tokenize function; pass options.tokenize to loadIndex()",
    );
  }
  if (
    (data.flags & FLAG_CUSTOM_TOKENIZE) === 0 &&
    options?.tokenize !== undefined
  ) {
    console.warn(
      "saraban: options.tokenize was passed to loadIndex(), but this index was built with the built-in tokenizer; queries may not match indexed terms.",
    );
  }

  const pipeline = createTextPipeline({
    stopwords: options?.stopwords ?? data.stopwords,
    minTokenLength: options?.minTokenLength ?? data.minTokenLength,
    maxTokenLength: options?.maxTokenLength ?? data.maxTokenLength,
    normalize: options?.normalize,
    tokenize: options?.tokenize,
  });

  const segmenterMatch =
    (data.flags & FLAG_CUSTOM_TOKENIZE) !== 0 ||
    computeSegmenterFingerprint() === data.segmenterFingerprint;

  if (!segmenterMatch) {
    const msg =
      "saraban: Intl.Segmenter('th') word boundaries differ from the runtime that built this index; Thai exact matches may differ.";
    if (onMismatch === "throw") throw new Error(msg);
    if (onMismatch === "warn") console.warn(msg);
  }

  return new SearchIndex<TField>(copy, data, pipeline, segmenterMatch);
}

export type {
  EditDistanceOption,
  IndexStats,
  LoadIndexOptions,
  PrefixOption,
  SearchHit,
  SearchOptions,
  SearchWeights,
  SegmenterMismatchBehavior,
  SuggestHit,
  SuggestOptions,
} from "./types.js";
