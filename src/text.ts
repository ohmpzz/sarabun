import { crc32, utf8Encode } from "./varint.js";

const ZERO_WIDTH_RE = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;
const DOUBLE_SARA_E_RE = /\u0E40\u0E40/g;
const SARA_AM_NIKHAHIT_FIRST_RE = /\u0E4D([\u0E48-\u0E4B]?)\u0E32/g;
const SARA_AM_TONE_FIRST_RE = /([\u0E48-\u0E4B])\u0E4D\u0E32/g;
const SARA_AM_TONE_AFTER_RE = /\u0E33([\u0E48-\u0E4B])/g;
const THAI_TONE_BEFORE_VOWEL_RE =
  /([\u0E48-\u0E4B])([\u0E31\u0E34-\u0E3A\u0E47])/g;
const THAI_DIGIT_RE = /[\u0E50-\u0E59]/g;
const APOSTROPHE_RE = /[\u2018\u2019\u02BC]/g;
const EXCESS_COMBINING_MARKS_RE = /(\p{M}{8})\p{M}+/gu;

export type NormalizeRule = readonly [
  pattern: RegExp,
  replace: (match: string, group1: string, group2: string) => string,
];

/**
 * Ordered rewrite rules applied before NFC and lowercasing. Shared by `normalizeText()`
 * and the offset-tracking normalizer in highlight.ts so the two cannot diverge.
 */
export const NORMALIZE_RULES: readonly NormalizeRule[] = [
  [ZERO_WIDTH_RE, () => ""],
  [DOUBLE_SARA_E_RE, () => "\u0E41"],
  [SARA_AM_NIKHAHIT_FIRST_RE, (_, tone) => `${tone}\u0E33`],
  [SARA_AM_TONE_FIRST_RE, (_, tone) => `${tone}\u0E33`],
  [SARA_AM_TONE_AFTER_RE, (_, tone) => `${tone}\u0E33`],
  [THAI_TONE_BEFORE_VOWEL_RE, (_, tone, vowel) => vowel + tone],
  [THAI_DIGIT_RE, (ch) => String(ch.charCodeAt(0) - 0x0e50)],
  [APOSTROPHE_RE, () => "'"],
  [EXCESS_COMBINING_MARKS_RE, (_, kept) => kept],
];

const THAI_CHAR_RE = /[\u0E00-\u0E7F]/;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;

export const DEFAULT_MAX_TOKEN_LENGTH = 128;
export const BUILTIN_NORMALIZER_VERSION = 1;

const SEGMENTER_PROBES = [
  "ระบบค้นหา",
  "กรุงเทพมหานคร",
  "น้ำพริกอ่อง",
  "ประสิทธิภาพ",
  "ภาษาไทยและอังกฤษ",
  "กาแฟดริปเชียงราย",
  "ต้มยำกุ้งน้ำข้น",
  "โครงสร้างข้อมูล",
  "อัลกอริทึม",
  "ความปลอดภัย",
  "นักพัฒนาซอฟต์แวร์",
  "สถาปัตยกรรม",
  "example.com",
  "node:fs",
  "https://example.com/docs/v1.2.3",
  "don't foo_bar 3.14 1,000",
] as const;

let sharedSegmenter: Intl.Segmenter | undefined;
let cachedSegmenterFingerprint: number | undefined;

export function hasWordSegmenter(): boolean {
  return typeof Intl !== "undefined" && typeof Intl.Segmenter === "function";
}

export function getWordSegmenter(): Intl.Segmenter {
  if (sharedSegmenter === undefined) {
    if (!hasWordSegmenter()) {
      throw new Error(
        "saraban: Intl.Segmenter is not available in this runtime (requires Node.js 22+, Chrome 87+, Safari 14.1+, or Firefox 125+). Provide a custom `tokenize` function to run without Intl.Segmenter.",
      );
    }
    sharedSegmenter = new Intl.Segmenter("th", { granularity: "word" });
  }
  return sharedSegmenter;
}

/**
 * Determine whether an `Intl.Segmenter` word segment contains an actual word token.
 * Falls back to `/[\p{L}\p{N}]/u` for Firefox's ICU4X single-word Thai/CJK quirk.
 */
export function isWordSegment(part: Intl.SegmentData): boolean {
  if (part.isWordLike) return true;
  const seg = part.segment;
  if (seg.length === 0 || (seg.length === 1 && seg.charCodeAt(0) === 0x20)) {
    return false;
  }
  return WORD_CHAR_RE.test(seg);
}

function isSplitPunctuation(text: string, i: number): boolean {
  const c = text.charCodeAt(i);
  if (c === 0x3a || c === 0xff1a) return true;
  if (c === 0x2e || c === 0xff0e) {
    const prev = i > 0 ? text.charCodeAt(i - 1) : 0;
    const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
    return !(prev >= 0x30 && prev <= 0x39 && next >= 0x30 && next <= 0x39);
  }
  return false;
}

/**
 * Normalize punctuation that diverges across ICU implementations while preserving
 * exact 1-to-1 UTF-16 code-unit length (`:` -> `" "`, non-decimal `.` -> `" "`).
 */
export function prepareForWordSegmentation(text: string): string {
  const len = text.length;
  let firstReplace = -1;
  for (let i = 0; i < len; i++) {
    if (isSplitPunctuation(text, i)) {
      firstReplace = i;
      break;
    }
  }
  if (firstReplace < 0) return text;

  let out = text.slice(0, firstReplace);
  for (let i = firstReplace; i < len; i++) {
    out += isSplitPunctuation(text, i) ? " " : (text[i] ?? "");
  }
  return out;
}

export function containsThai(str: string): boolean {
  return THAI_CHAR_RE.test(str);
}

export function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function sliceCodeUnitsSafe(str: string, maxCodeUnits: number): string {
  if (str.length <= maxCodeUnits) return str;
  if (maxCodeUnits <= 0) return "";
  let end = maxCodeUnits;
  const last = str.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return str.slice(0, end);
}

export function computeSegmenterFingerprint(): number {
  if (cachedSegmenterFingerprint !== undefined) {
    return cachedSegmenterFingerprint;
  }
  const segmenter = getWordSegmenter();
  let joined = "";
  for (const phrase of SEGMENTER_PROBES) {
    for (const part of segmenter.segment(prepareForWordSegmentation(phrase))) {
      if (isWordSegment(part)) joined += `${part.segment}\0`;
    }
    joined += "\n";
  }
  cachedSegmenterFingerprint = crc32(utf8Encode(joined));
  return cachedSegmenterFingerprint;
}

/**
 * Normalize Thai and English text into a canonical lowercase form:
 * - Removes zero-width / invisible characters (ZWSP, ZWNJ, ZWJ, BOM, soft hyphen)
 * - Normalizes Thai Sara Ae (`เเ` -> `แ`) and Sara Am (`ํ` + `า` / `ํ` + tone + `า` / `ำ` + tone -> tone + `ำ`)
 * - Reorders misplaced Thai tone marks typed before upper/lower vowels
 * - Folds Thai digits (`๐`–`๙`) to ASCII digits (`0`–`9`)
 * - Caps hostile combining-mark runs before Unicode NFC normalization and lowercasing
 */
export function normalizeText(input: string): string {
  if (input.length === 0) return "";
  let out = input;
  for (const [pattern, replace] of NORMALIZE_RULES) {
    out = out.replace(pattern, replace);
  }
  return out.normalize("NFC").toLowerCase();
}

export interface TokenizeOptions {
  readonly stopwords?: ReadonlySet<string> | undefined;
  readonly minTokenLength?: number | undefined;
  readonly maxTokenLength?: number | undefined;
}

export function codePointLength(str: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) i++;
    count++;
  }
  return count;
}

export function truncateCodePoints(str: string, maxLen: number): string {
  if (maxLen <= 0 || str.length <= maxLen) return str;
  let count = 0;
  let i = 0;
  while (i < str.length && count < maxLen) {
    const code = str.charCodeAt(i);
    i += code >= 0xd800 && code <= 0xdbff && i + 1 < str.length ? 2 : 1;
    count++;
  }
  return i < str.length ? str.slice(0, i) : str;
}

export function toCodePoints(str: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < str.length; i++) {
    const cp = str.codePointAt(i);
    if (cp === undefined) break;
    out.push(cp);
    if (cp > 0xffff) i++;
  }
  return out;
}

/** Truncate a raw token, or return `undefined` if length or stopword filters drop it. */
function filterToken(
  raw: string,
  minLen: number,
  maxLen: number,
  stopwords: ReadonlySet<string> | undefined,
): string | undefined {
  if (raw.length === 0) return undefined;
  const tok = maxLen > 0 ? truncateCodePoints(raw, maxLen) : raw;
  if (minLen > 1 && codePointLength(tok) < minLen) return undefined;
  return stopwords?.has(tok) ? undefined : tok;
}

/**
 * Tokenize already-normalized Thai, English, or mixed text using Web Standard `Intl.Segmenter`.
 */
export function tokenizeText(
  normalizedText: string,
  options?: TokenizeOptions,
): string[] {
  if (normalizedText.length === 0) return [];
  const segmenter = getWordSegmenter();
  const minLen = options?.minTokenLength ?? 1;
  const maxLen = options?.maxTokenLength ?? DEFAULT_MAX_TOKEN_LENGTH;
  const stopwords = options?.stopwords;
  const tokens: string[] = [];

  for (const part of segmenter.segment(
    prepareForWordSegmentation(normalizedText),
  )) {
    if (isWordSegment(part)) {
      const tok = filterToken(part.segment, minLen, maxLen, stopwords);
      if (tok !== undefined) tokens.push(tok);
    }
  }
  return tokens;
}

export interface TextPipeline {
  readonly stopwords: readonly string[];
  readonly minTokenLength: number;
  readonly maxTokenLength: number;
  readonly hasCustomNormalize: boolean;
  readonly hasCustomTokenize: boolean;
  readonly customTokenize: ((normalizedText: string) => string[]) | undefined;
  analyze(text: string): string[];
  /** Apply truncation, minimum length, and stopwords to one raw token. */
  filterToken(raw: string): string | undefined;
  normalize(text: string): string;
}

export function createTextPipeline(options?: {
  readonly stopwords?: ReadonlySet<string> | readonly string[] | undefined;
  readonly minTokenLength?: number | undefined;
  readonly maxTokenLength?: number | undefined;
  readonly normalize?: ((text: string) => string) | undefined;
  readonly tokenize?: ((normalizedText: string) => string[]) | undefined;
}): TextPipeline {
  const norm = options?.normalize ?? normalizeText;
  const customTokenize = options?.tokenize;
  const minTokenLength = options?.minTokenLength ?? 1;
  const maxTokenLength = options?.maxTokenLength ?? DEFAULT_MAX_TOKEN_LENGTH;

  if (!Number.isInteger(minTokenLength) || minTokenLength < 0) {
    throw new RangeError(
      `minTokenLength must be a non-negative integer, got ${minTokenLength}`,
    );
  }
  if (!Number.isInteger(maxTokenLength) || maxTokenLength < 0) {
    throw new RangeError(
      `maxTokenLength must be a non-negative integer, got ${maxTokenLength}`,
    );
  }

  let stopwordsSet: ReadonlySet<string> | undefined;
  let stopwordsList: readonly string[] = [];
  if (options?.stopwords !== undefined) {
    const normalizedSet = new Set<string>();
    for (const w of options.stopwords) {
      const nw = norm(w);
      if (nw.length > 0) normalizedSet.add(nw);
    }
    if (normalizedSet.size > 0) {
      stopwordsSet = normalizedSet;
      stopwordsList = Array.from(normalizedSet).sort();
    }
  }

  const filter = (raw: string): string | undefined =>
    filterToken(raw, minTokenLength, maxTokenLength, stopwordsSet);

  return {
    stopwords: stopwordsList,
    minTokenLength,
    maxTokenLength,
    hasCustomNormalize: options?.normalize !== undefined,
    hasCustomTokenize: customTokenize !== undefined,
    customTokenize,
    normalize: norm,
    filterToken: filter,
    analyze(text: string): string[] {
      const normalized = norm(text);
      if (normalized.length === 0) return [];
      if (customTokenize !== undefined) {
        const out: string[] = [];
        for (const item of customTokenize(normalized)) {
          const tok = filter(item);
          if (tok !== undefined) out.push(tok);
        }
        return out;
      }
      return tokenizeText(normalized, {
        stopwords: stopwordsSet,
        minTokenLength,
        maxTokenLength,
      });
    },
  };
}
