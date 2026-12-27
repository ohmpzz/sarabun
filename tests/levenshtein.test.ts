import { describe, expect, it } from "vitest";
import { compareCodePoints, FstBuilder, FstReader } from "../src/fst.js";
import { intersectFstLevenshtein } from "../src/levenshtein.js";
import { toCodePoints } from "../src/text.js";

/** Reference OSA Damerau-Levenshtein oracle used to verify FST intersection. */
function damerauLevenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const ca = toCodePoints(a);
  const cb = toCodePoints(b);
  const m = ca.length;
  const n = cb.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prevPrev = new Uint16Array(n + 1);
  let prev = new Uint16Array(n + 1);
  let curr = new Uint16Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ai = ca[i - 1];
    const aiPrev = i > 1 ? ca[i - 2] : -1;
    for (let j = 1; j <= n; j++) {
      const bj = cb[j - 1];
      let best = Math.min(
        (prev[j] ?? 0) + 1,
        (curr[j - 1] ?? 0) + 1,
        (prev[j - 1] ?? 0) + (ai === bj ? 0 : 1),
      );
      if (i > 1 && j > 1 && ai === cb[j - 2] && aiPrev === bj) {
        best = Math.min(best, (prevPrev[j - 2] ?? 0) + 1);
      }
      curr[j] = best;
    }
    const tmp = prevPrev;
    prevPrev = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n] ?? 0;
}

describe("damerauLevenshtein & FST intersection", () => {
  it("computes exact OSA Damerau-Levenshtein distance including transpositions", () => {
    expect(damerauLevenshtein("the", "teh")).toBe(1);
    expect(damerauLevenshtein("receive", "recieve")).toBe(1);
    expect(damerauLevenshtein("search", "saerch")).toBe(1);
    expect(damerauLevenshtein("กรุงเทพ", "กรุงเทะ")).toBe(1);
    expect(damerauLevenshtein("ค้นหา", "คั้นหา")).toBe(1);
    expect(damerauLevenshtein("algorithm", "algrithm")).toBe(1);
    expect(damerauLevenshtein("algorithm", "algoritmh")).toBe(1);
    expect(damerauLevenshtein("ca", "abc")).toBe(3); // OSA (restricted DL)
  });

  it("matches brute-force oracle 100% on English + Thai vocabulary for d=0, 1, 2", () => {
    const vocab = [
      "the",
      "teh",
      "then",
      "they",
      "them",
      "there",
      "receive",
      "recieve",
      "deceive",
      "search",
      "saerch",
      "serach",
      "searching",
      "engine",
      "engnie",
      "typescript",
      "javascript",
      "กรุงเทพ",
      "กรุงเทะ",
      "กรุงเทพมหานคร",
      "ค้นหา",
      "คั้นหา",
      "ค้หาน",
      "บทความ",
      "บทควา",
      "ภาษาไทย",
      "ภาษไทย",
      "ประสิทธิภาพ",
      "ประสิทธภาพ",
      "a",
      "ab",
      "ba",
      "abc",
      "acb",
      "bac",
      "cab",
      "cba",
    ];

    const uniqueSorted = Array.from(new Set(vocab)).sort((a, b) =>
      compareCodePoints(toCodePoints(a), toCodePoints(b)),
    );

    const builder = new FstBuilder();
    for (let i = 0; i < uniqueSorted.length; i++) {
      const w = uniqueSorted[i];
      if (w !== undefined) {
        builder.insert(w, i * 10);
      }
    }
    const fst = new FstReader(builder.finish());

    const queries = [
      "the",
      "teh",
      "receive",
      "saerch",
      "engnie",
      "typescrpit",
      "กรุงเทพ",
      "กรุงเทะ",
      "ค้นหา",
      "ค้หาน",
      "ภาษไทย",
      "ประสิทธภาพ",
      "ab",
      "abc",
      "xyz",
    ];

    for (const maxDistance of [0, 1, 2] as const) {
      for (const q of queries) {
        const actual = intersectFstLevenshtein(fst, q, { maxDistance });
        const expected = uniqueSorted
          .map((term, idx) => ({
            term,
            value: idx * 10,
            distance: damerauLevenshtein(q, term),
          }))
          .filter((x) => x.distance <= maxDistance);

        expect(actual).toEqual(expected);
      }
    }
  });

  it("supports fuzzy prefix matching", () => {
    const words = ["search", "searching", "searcher", "server", "service"].sort(
      (a, b) => compareCodePoints(toCodePoints(a), toCodePoints(b)),
    );
    const builder = new FstBuilder();
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (w !== undefined) builder.insert(w, i);
    }
    const fst = new FstReader(builder.finish());

    // Typo in prefix "saerch" (transposition d=1) should match search, searcher, searching
    const matches = intersectFstLevenshtein(fst, "saerch", {
      maxDistance: 1,
      prefix: true,
    });
    const terms = matches.map((m) => m.term);
    expect(terms).toContain("search");
    expect(terms).toContain("searcher");
    expect(terms).toContain("searching");
    expect(terms).not.toContain("service");
  });
});
