import { describe, expect, it } from "vitest";
import { compareCodePoints, FstBuilder, FstReader } from "../src/fst.js";
import { intersectFstLevenshtein } from "../src/levenshtein.js";
import { toCodePoints } from "../src/text.js";

describe("FstBuilder & FstReader", () => {
  it("handles empty FST", () => {
    const bytes = new FstBuilder().finish();
    const fst = new FstReader(bytes);
    expect(fst.isEmpty).toBe(true);
    expect(fst.get("hello")).toBe(-1);
    expect(fst.collectPrefix("h")).toEqual([]);
  });

  it("handles prefix-overlapping keys with exact output pushing", () => {
    const entries: Array<[string, number]> = [
      ["a", 100],
      ["car", 42],
      ["card", 7],
      ["care", 999],
      ["careful", 0],
      ["cart", 5],
      ["cat", 123456],
      ["dog", 88888888],
    ];
    entries.sort((x, y) =>
      compareCodePoints(toCodePoints(x[0]), toCodePoints(y[0])),
    );

    const builder = new FstBuilder();
    for (const [k, v] of entries) {
      builder.insert(k, v);
    }
    const fst = new FstReader(builder.finish());

    for (const [k, v] of entries) {
      expect(fst.get(k)).toBe(v);
    }
    expect(fst.get("ca")).toBe(-1);
    expect(fst.get("cars")).toBe(-1);
    expect(fst.get("zebra")).toBe(-1);
  });

  it("supports Thai terms, mixed Unicode, and prefix collection", () => {
    const entries: Array<[string, number]> = [
      ["กรุง", 10],
      ["กรุงเทพ", 20],
      ["กรุงเทพมหานคร", 30],
      ["กรุณา", 40],
      ["ค้นหา", 50],
      ["ค้นพบ", 60],
      ["ภาษาไทย", 70],
      ["🚀rocket", 80],
    ];
    entries.sort((x, y) =>
      compareCodePoints(toCodePoints(x[0]), toCodePoints(y[0])),
    );

    const builder = new FstBuilder();
    for (const [k, v] of entries) {
      builder.insert(k, v);
    }
    const fst = new FstReader(builder.finish());

    for (const [k, v] of entries) {
      expect(fst.get(k)).toBe(v);
    }

    const prefixMatches = fst.collectPrefix("กรุง");
    expect(prefixMatches).toEqual([
      { term: "กรุง", value: 10 },
      { term: "กรุงเทพ", value: 20 },
      { term: "กรุงเทพมหานคร", value: 30 },
    ]);
  });

  it("compresses shared prefixes and suffixes via minimization", () => {
    const prefixes = ["pre", "re", "un", "de", "in", "out", "over", "under"];
    const stems = ["search", "build", "index", "match", "query", "score"];
    const suffixes = ["ing", "ed", "er", "ers", "able", "tion"];

    const words: string[] = [];
    for (const p of prefixes) {
      for (const s of stems) {
        for (const sf of suffixes) {
          words.push(`${p}${s}${sf}`);
        }
      }
    }
    words.sort((a, b) => compareCodePoints(toCodePoints(a), toCodePoints(b)));

    const builder = new FstBuilder();
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (w !== undefined) {
        builder.insert(w, i * 17);
      }
    }
    const bytes = builder.finish();
    const fst = new FstReader(bytes);

    // Every single word must map back to its exact value
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (w !== undefined) {
        expect(fst.get(w)).toBe(i * 17);
      }
    }

    // FST should be dramatically smaller than raw UTF-8 strings alone
    const rawUtf8Size = words.reduce((acc, w) => acc + w.length, 0);
    expect(bytes.byteLength).toBeLessThan(rawUtf8Size * 0.7);
  });

  it("traverses very long tokens iteratively without stack overflow and enforces maxDepth", () => {
    const longTerm = "a".repeat(6000);
    const builder = new FstBuilder();
    builder.insert(longTerm, 42);
    const fst = new FstReader(builder.finish());

    expect(fst.get(longTerm)).toBe(42);
    // Default maxDepth (512) stops deep traversal safely
    expect(fst.collectPrefix("a", 5)).toEqual([]);

    // Explicit higher maxDepth traverses 6,000-char token iteratively without stack overflow
    const prefix = fst.collectPrefix("a", 5, 100_000, undefined, 7000);
    expect(prefix).toEqual([{ term: longTerm, value: 42 }]);

    const fuzzy = intersectFstLevenshtein(fst, "a", {
      maxDistance: 1,
      prefix: true,
      limit: 5,
      maxDepth: 7000,
    });
    expect(fuzzy).toEqual([{ term: longTerm, value: 42, distance: 0 }]);
  });

  it("rejects out-of-order insertions, self-loops, out-of-bounds roots, and bounds DAG bombs", () => {
    const builder = new FstBuilder();
    builder.insert("banana", 1);
    expect(() => builder.insert("apple", 2)).toThrow();
    expect(() => builder.insert("banana", 3)).toThrow();

    // Out-of-bounds rootAddr
    const badRoot = new Uint8Array([0x01, 0x05, 0x00, 0x00, 0x00]);
    expect(() => new FstReader(badRoot)).toThrow();

    // Crafted 7-byte self-loop FST (relTarget === 0)
    const loopFst = new Uint8Array([1 << 2, 97, 0, 0, 0, 0, 0]);
    const lfst = new FstReader(loopFst);
    expect(() => lfst.get("a")).toThrow(/invalid transition target/i);
    expect(() => lfst.collectPrefix("a", 5)).toThrow(
      /invalid transition target/i,
    );

    // Crafted 28-level diamond DAG bomb (2^28 = 268M paths in <160 bytes)
    const levels = 28;
    const buf: number[] = [0x01];
    const addrs = [0];
    for (let i = 1; i <= levels; i++) {
      const addr = buf.length;
      addrs.push(addr);
      const rel = addr - (addrs[i - 1] ?? 0);
      buf.push(2 << 2, 97, rel * 2, 1, rel * 2);
    }
    const dagBytes = new Uint8Array(buf.length + 4);
    dagBytes.set(buf, 0);
    new DataView(dagBytes.buffer).setUint32(
      buf.length,
      addrs[levels] ?? 0,
      true,
    );
    const dagFst = new FstReader(dagBytes);

    // Must terminate quickly via maxSteps budget instead of hanging
    const bounded = dagFst.collectPrefix("a", Infinity, 5000);
    expect(bounded.length).toBeLessThan(5000);

    const boundedFuzzy = intersectFstLevenshtein(dagFst, "a", {
      maxDistance: 1,
      prefix: true,
      limit: Infinity,
      maxSteps: 5000,
    });
    expect(boundedFuzzy.length).toBeLessThan(5000);
  });
});
