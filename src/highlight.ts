import {
  DEFAULT_MAX_TOKEN_LENGTH,
  getWordSegmenter,
  hasWordSegmenter,
  isWordSegment,
  NORMALIZE_RULES,
  normalizeText,
  prepareForWordSegmentation,
  truncateCodePoints,
} from "./text.js";
import type { SearchHit } from "./types.js";

export interface MatchRange {
  readonly start: number;
  readonly end: number;
}

export interface HighlightOptions {
  /**
   * Opening tag or string inserted raw (unescaped) before each match.
   * Must be trusted markup — never pass untrusted user input. Default: "<mark>"
   */
  readonly openTag?: string;
  /**
   * Closing tag or string inserted raw (unescaped) after each match.
   * Must be trusted markup — never pass untrusted user input. Default: "</mark>"
   */
  readonly closeTag?: string;
  /** Escape HTML special characters in text before wrapping matches. Default: true */
  readonly escapeHtml?: boolean;
  /** Optional custom normalizer (defaults to built-in Thai + English normalizer). */
  readonly normalize?: (text: string) => string;
  /** Optional custom tokenizer used to locate candidate spans when matching terms. */
  readonly tokenize?: (normalizedText: string) => string[];
}

export interface SnippetOptions extends HighlightOptions {
  /** Approximate maximum snippet length in UTF-16 code units. Default: 160 */
  readonly maxLength?: number;
  /**
   * Ellipsis string inserted raw (unescaped) when text is truncated.
   * Must be trusted text/markup — never pass untrusted user input. Default: "..."
   */
  readonly ellipsis?: string;
}

// One NFC composition unit: a base character plus marks and conjoining Hangul jamo
const COMPOSITION_UNIT_RE = /[\s\S][\p{M}\u1160-\u11FF]*/gu;
const HTML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtmlText(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

interface MappedNormalized {
  readonly normalized: string;
  readonly origStarts: number[];
  readonly origEnds: number[];
}

/**
 * Produce exactly `normalizeText(text)` while tracking each normalized UTF-16 code
 * unit back to its `[start, end)` span in the original string.
 */
function normalizeWithMap(text: string): MappedNormalized {
  let current = text;
  let starts = Array.from({ length: text.length }, (_, i) => i);
  let ends = starts.map((i) => i + 1);

  for (const [pattern, replace] of NORMALIZE_RULES) {
    let out = "";
    let cursor = 0;
    const nextStarts: number[] = [];
    const nextEnds: number[] = [];
    const copyUntil = (end: number): void => {
      out += current.slice(cursor, end);
      for (; cursor < end; cursor++) {
        nextStarts.push(starts[cursor] ?? 0);
        nextEnds.push(ends[cursor] ?? 0);
      }
    };

    for (const m of current.matchAll(pattern)) {
      copyUntil(m.index);
      const matchEnd = m.index + m[0].length;
      const replacement = replace(m[0], m[1] ?? "", m[2] ?? "");
      out += replacement;
      for (let k = 0; k < replacement.length; k++) {
        nextStarts.push(starts[m.index] ?? 0);
        nextEnds.push(ends[matchEnd - 1] ?? 0);
      }
      cursor = matchEnd;
    }
    if (cursor === 0) continue;
    copyUntil(current.length);
    current = out;
    starts = nextStarts;
    ends = nextEnds;
  }

  const origStarts: number[] = [];
  const origEnds: number[] = [];
  for (const m of current.matchAll(COMPOSITION_UNIT_RE)) {
    const start = starts[m.index] ?? 0;
    const end = ends[m.index + m[0].length - 1] ?? 0;
    const unitLength = m[0].normalize("NFC").toLowerCase().length;
    for (let k = 0; k < unitLength; k++) {
      origStarts.push(start);
      origEnds.push(end);
    }
  }

  // Lowercase the whole string: some mappings (Greek final sigma) depend on context
  return {
    normalized: current.normalize("NFC").toLowerCase(),
    origStarts,
    origEnds,
  };
}

function mergeRange(ranges: MatchRange[], start: number, end: number): void {
  const prev = ranges[ranges.length - 1];
  if (prev !== undefined && prev.end >= start) {
    ranges[ranges.length - 1] = {
      start: prev.start,
      end: Math.max(prev.end, end),
    };
  } else {
    ranges.push({ start, end });
  }
}

function resolveTerms(
  hitOrTerms: SearchHit | readonly string[],
): readonly string[] {
  return Array.isArray(hitOrTerms)
    ? hitOrTerms
    : (hitOrTerms as SearchHit).terms;
}

/**
 * Find character offset ranges `[start, end)` in the original `text` that match
 * any of the given normalized `terms` (typically `hit.terms` from `index.search()`).
 */
export function findMatchRanges(
  text: string,
  hitOrTerms: SearchHit | readonly string[],
  normalize: (text: string) => string = normalizeText,
  tokenize?: (normalizedText: string) => string[],
): MatchRange[] {
  const terms = resolveTerms(hitOrTerms);
  if (text.length === 0 || terms.length === 0) return [];

  const termSet = new Set<string>();
  for (const t of terms) {
    if (t.length === 0) continue;
    termSet.add(t); // hit.terms are already normalized
    termSet.add(normalize(t));
  }
  // The index stores very long words truncated, so compare them the same way
  const matches = (token: string): boolean =>
    termSet.has(token) ||
    (token.length > DEFAULT_MAX_TOKEN_LENGTH &&
      termSet.has(truncateCodePoints(token, DEFAULT_MAX_TOKEN_LENGTH)));

  const ranges: MatchRange[] = [];
  const isBuiltinNorm = normalize === normalizeText;

  if (tokenize !== undefined) {
    const mapped = isBuiltinNorm ? normalizeWithMap(text) : undefined;
    const normalized = mapped ? mapped.normalized : normalize(text);

    if (mapped || normalized.length === text.length) {
      let cursor = 0;
      for (const tok of tokenize(normalized)) {
        if (tok.length === 0) continue;
        const pos = normalized.indexOf(tok, cursor);
        if (pos < 0) continue;
        cursor = pos + 1;
        if (!matches(tok)) continue;
        const origStart = mapped ? mapped.origStarts[pos] : pos;
        const origEnd = mapped
          ? mapped.origEnds[pos + tok.length - 1]
          : pos + tok.length;
        if (origStart !== undefined && origEnd !== undefined) {
          mergeRange(ranges, origStart, origEnd);
        }
      }
      return ranges;
    }

    // Fallback when custom normalize changes string length: align whitespace chunks
    for (const m of text.matchAll(/\S+/g)) {
      if (tokenize(normalize(m[0])).some(matches)) {
        mergeRange(ranges, m.index, m.index + m[0].length);
      }
    }
    return ranges;
  }

  const segmenter = getWordSegmenter();
  const mapped = isBuiltinNorm ? normalizeWithMap(text) : undefined;
  const source = mapped ? mapped.normalized : text;

  for (const part of segmenter.segment(prepareForWordSegmentation(source))) {
    if (!isWordSegment(part)) continue;
    const candidate = mapped ? part.segment : normalize(part.segment);
    if (!matches(candidate)) continue;
    const start = mapped ? mapped.origStarts[part.index] : part.index;
    const end = mapped
      ? mapped.origEnds[part.index + part.segment.length - 1]
      : part.index + part.segment.length;
    if (start !== undefined && end !== undefined) {
      mergeRange(ranges, start, end);
    }
  }
  return ranges;
}

function renderRanges(
  text: string,
  ranges: readonly MatchRange[],
  windowStart: number,
  windowEnd: number,
  options?: HighlightOptions,
): string {
  const openTag = options?.openTag ?? "<mark>";
  const closeTag = options?.closeTag ?? "</mark>";
  const fmt = (options?.escapeHtml ?? true) ? escapeHtmlText : (s: string) => s;

  let out = "";
  let cursor = windowStart;
  for (const r of ranges) {
    if (r.end <= windowStart) continue;
    if (r.start >= windowEnd) break;
    const segStart = Math.max(r.start, windowStart);
    const segEnd = Math.min(r.end, windowEnd);
    if (segStart > cursor) out += fmt(text.slice(cursor, segStart));
    out += openTag + fmt(text.slice(segStart, segEnd)) + closeTag;
    cursor = segEnd;
  }
  if (cursor < windowEnd) out += fmt(text.slice(cursor, windowEnd));
  return out;
}

/**
 * Wrap matched terms in `text` with `openTag` / `closeTag` (default `<mark>...</mark>`).
 * Accepts either a `SearchHit` or a `readonly string[]` of terms.
 * Escapes HTML special characters by default (`escapeHtml: true`) for safe `innerHTML` usage.
 */
export function highlight(
  text: string,
  hitOrTerms: SearchHit | readonly string[],
  options?: HighlightOptions,
): string {
  const ranges = findMatchRanges(
    text,
    hitOrTerms,
    options?.normalize,
    options?.tokenize,
  );
  return renderRanges(text, ranges, 0, text.length, options);
}

/**
 * Extract a concise contextual snippet around the densest cluster of matched terms
 * and highlight them. Accepts either a `SearchHit` or a `readonly string[]` of terms.
 */
export function createSnippet(
  text: string,
  hitOrTerms: SearchHit | readonly string[],
  options?: SnippetOptions,
): string {
  if (text.length === 0) return "";
  const maxLength = options?.maxLength ?? 160;
  if (!(maxLength >= 1)) {
    throw new RangeError(`maxLength must be >= 1, got ${maxLength}`);
  }
  const ellipsis = options?.ellipsis ?? "...";
  const ranges = findMatchRanges(
    text,
    hitOrTerms,
    options?.normalize,
    options?.tokenize,
  );

  if (text.length <= maxLength) {
    return renderRanges(text, ranges, 0, text.length, options);
  }

  let windowStart = 0;
  let anchor: MatchRange | undefined;
  if (ranges.length > 0) {
    let bestCount = 0;
    anchor = ranges[0];
    for (let i = 0; i < ranges.length; i++) {
      const rStart = ranges[i]?.start ?? 0;
      let count = 0;
      for (let j = i; j < ranges.length; j++) {
        if ((ranges[j]?.end ?? 0) - rStart <= maxLength) count++;
        else break;
      }
      if (count > bestCount) {
        bestCount = count;
        anchor = ranges[i];
      }
    }
    windowStart = Math.max(
      0,
      (anchor?.start ?? 0) - Math.floor(maxLength * 0.25),
    );
    if (windowStart + maxLength > text.length) {
      windowStart = Math.max(0, text.length - maxLength);
    }
  }

  let windowEnd = Math.min(text.length, windowStart + maxLength);

  if (options?.tokenize === undefined && hasWordSegmenter()) {
    const segmenter = getWordSegmenter();
    if (windowStart > 0) {
      for (const part of segmenter.segment(text)) {
        if (part.index >= windowStart) {
          // Never snap past the match when it sits inside a long segment (URLs)
          windowStart = Math.min(part.index, anchor?.start ?? part.index);
          break;
        }
      }
    }
    if (windowEnd < text.length) {
      let snapped = windowEnd;
      for (const part of segmenter.segment(text)) {
        const segEnd = part.index + part.segment.length;
        if (segEnd <= windowEnd) snapped = segEnd;
        else break;
      }
      if (anchor !== undefined) {
        snapped = Math.max(snapped, Math.min(anchor.end, windowEnd));
      }
      if (snapped > windowStart) windowEnd = snapped;
    }
  }

  if (windowStart > 0 && windowStart < text.length) {
    const c = text.charCodeAt(windowStart);
    if (c >= 0xdc00 && c <= 0xdfff) windowStart++;
  }
  if (windowEnd > windowStart && windowEnd < text.length) {
    const c = text.charCodeAt(windowEnd - 1);
    if (c >= 0xd800 && c <= 0xdbff) windowEnd--;
  }

  return (
    (windowStart > 0 ? ellipsis : "") +
    renderRanges(text, ranges, windowStart, windowEnd, options) +
    (windowEnd < text.length ? ellipsis : "")
  );
}
