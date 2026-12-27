export type FieldValue = string | readonly string[] | null | undefined;

/**
 * Document shape accepted by `IndexBuilder.add()` / `addAll()`.
 * When field names are known statically (e.g. `createIndex({ fields: ["title", "body"] })`),
 * only those indexed fields are constrained to `FieldValue`, so plain interfaces and objects
 * with unrelated non-string fields (such as booleans, numbers, or Dates) are accepted directly.
 *
 * Document IDs must be non-empty well-formed strings (use `String(row.id)` for numeric IDs).
 */
export type DocumentInput<TField extends string = string> =
  string extends TField
    ? { readonly id: string }
    : { readonly id: string } & { readonly [K in TField]?: FieldValue };

export interface BM25Options {
  /** Term frequency saturation parameter. Default: 1.2 */
  readonly k1?: number;
  /** Document length normalization parameter (0..1). Default: 0.75 */
  readonly b?: number;
}

export interface IndexOptions<TField extends string = string> {
  /** Field names to index (order is preserved in the binary format). */
  readonly fields: readonly TField[];
  /** Default per-field score multipliers. Default: 1 for each field. */
  readonly boost?: Readonly<Partial<Record<TField, number>>>;
  /** BM25 ranking parameters. */
  readonly bm25?: BM25Options;
  /** Optional stopwords excluded after normalization and tokenization. Persisted in binary snapshots. */
  readonly stopwords?: ReadonlySet<string> | readonly string[];
  /** Minimum character length (in Unicode code points) of an indexed token. Default: 1 */
  readonly minTokenLength?: number;
  /** Maximum character length (in Unicode code points) of an indexed token (longer tokens are truncated). Default: 128 */
  readonly maxTokenLength?: number;
  /** Optional custom normalization function. Defaults to built-in Thai + English normalizer. */
  readonly normalize?: (text: string) => string;
  /** Optional custom tokenizer function. Defaults to Intl.Segmenter word tokenizer. */
  readonly tokenize?: (normalizedText: string) => string[];
}

export type EditDistanceOption = 0 | 1 | 2 | "auto";

export type PrefixOption = boolean | "last";

export interface SearchWeights {
  /**
   * Score weight applied per edit distance (`fuzzy ** distance`), in `[0, 1]`.
   * Setting `0` eliminates fuzzy matches; `1` applies no reduction. Default: 0.7
   */
  readonly fuzzy?: number;
  /**
   * Score weight applied to prefix extensions (`term !== queryTerm`), in `[0, 1]`.
   * Setting `0` eliminates prefix extensions; `1` applies no reduction. Default: 0.8
   */
  readonly prefix?: number;
}

export interface SearchOptions<TField extends string = string> {
  /** Maximum number of results to return (non-negative integer). Default: 10 */
  readonly limit?: number;
  /**
   * Maximum Optimal String Alignment (OSA) edit distance for fuzzy matching.
   * - `0`: exact match only
   * - `1` or `2`: allow up to 1 or 2 edits (insert, delete, substitute, adjacent swap)
   * - `"auto"`: English/Latin (`<=2: 0`, `3–5: 1`, `>=6: 2`), Thai (`<=5: 0`, `6–9: 1`, `>=10: 2`)
   *   Numeric terms (years, prices, versions) always use `0`.
   * Note: in prefix mode, terms of `<=2` code points are always capped to edit distance `0`.
   * Default: "auto"
   */
  readonly maxEditDistance?: EditDistanceOption;
  /**
   * Enable prefix matching (useful for typeahead / autocomplete).
   * - `false`: disable prefix matching (default)
   * - `true`: enable prefix matching on every query term
   * - `"last"`: enable prefix matching only on the last word typed (none if it is a stopword)
   */
  readonly prefix?: PrefixOption;
  /** How multiple query terms are combined. Default: "or" */
  readonly operator?: "and" | "or";
  /** Restrict search to a subset of indexed fields. Unknown field names throw an Error. */
  readonly fields?: readonly TField[];
  /** Override per-field boost multipliers for this query. Unknown field names throw an Error. */
  readonly boost?: Readonly<Partial<Record<TField, number>>>;
  /** Score weights in `[0, 1]` for fuzzy and prefix matches. */
  readonly weights?: SearchWeights;
  /** Exclude hits with a score strictly below this threshold. Default: 0 */
  readonly minScore?: number;
  /** Optional predicate to filter documents by external ID. Not an access-control boundary. */
  readonly filter?: (id: string) => boolean;
}

export interface SuggestOptions {
  /** Maximum number of suggested terms to return (non-negative integer). Default: 10 */
  readonly limit?: number;
  /** Maximum edit distance for fuzzy suggestions. Default: 0 (exact prefix) */
  readonly maxEditDistance?: 0 | 1 | 2;
}

export interface SuggestHit {
  /** Suggested completion text. Treat as untrusted text (e.g. render via `textContent`). */
  readonly text: string;
  /** Number of indexed documents containing the suggested term. */
  readonly documentFrequency: number;
  /** OSA edit distance between the prefix token and the matched dictionary prefix (0 = exact). */
  readonly distance: number;
}

export interface SearchHit {
  /** Document external ID. */
  readonly id: string;
  /** BM25 relevance score (summed per-field BM25 with shared IDF). */
  readonly score: number;
  /** Distinct normalized index terms that matched this document. */
  readonly terms: string[];
}

export interface IndexStats {
  readonly documentCount: number;
  readonly termCount: number;
  readonly fields: readonly string[];
  readonly byteLength: number;
  readonly fstByteLength: number;
  readonly postingsByteLength: number;
  /**
   * Whether the current runtime's `Intl.Segmenter("th")` matches the fingerprint recorded
   * when the index was built (always `true` when using a custom tokenizer).
   */
  readonly segmenterMatch: boolean;
}

export type SegmenterMismatchBehavior = "ignore" | "warn" | "throw";

export interface LoadIndexOptions<TField extends string = string> {
  /**
   * Optional expected field schema. When provided, `loadIndex()` validates that the
   * loaded snapshot contains the exact same fields and narrows `SearchIndex<TField>`.
   */
  readonly fields?: readonly TField[];
  /**
   * Action to take when the runtime's `Intl.Segmenter("th")` differs from build time.
   * Default: `"warn"` (always reported via `index.stats().segmenterMatch`).
   */
  readonly onSegmenterMismatch?: SegmenterMismatchBehavior;
  /** Optional stopwords override (defaults to stopwords persisted in the binary index). */
  readonly stopwords?: ReadonlySet<string> | readonly string[];
  /** Minimum token length override (defaults to value persisted in the binary index). */
  readonly minTokenLength?: number;
  /** Maximum token length override (defaults to value persisted in the binary index). */
  readonly maxTokenLength?: number;
  /** Required if the index was built with a custom `normalize` function. */
  readonly normalize?: (text: string) => string;
  /** Required if the index was built with a custom `tokenize` function. */
  readonly tokenize?: (normalizedText: string) => string[];
}
