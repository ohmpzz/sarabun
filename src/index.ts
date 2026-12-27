export { createIndex, IndexBuilder } from "./builder.js";
export {
  createSnippet,
  findMatchRanges,
  type HighlightOptions,
  highlight,
  type MatchRange,
  type SnippetOptions,
} from "./highlight.js";
export { loadIndex, SearchIndex } from "./search.js";
export {
  normalizeText,
  type TokenizeOptions,
  tokenizeText,
} from "./text.js";
export type {
  BM25Options,
  DocumentInput,
  EditDistanceOption,
  FieldValue,
  IndexOptions,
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
