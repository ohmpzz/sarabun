import { describe, expect, it, vi } from "vitest";
import {
  isWordSegment,
  normalizeText,
  prepareForWordSegmentation,
  tokenizeText,
} from "../src/text.js";

describe("normalizeText", () => {
  it("normalizes Thai Sara Am variants identically", () => {
    // น้ำ (standard U+0E19 U+0E49 U+0E33) vs นํ้า (U+0E19 U+0E4D U+0E49 U+0E32)
    expect(normalizeText("น้ำใส")).toBe(normalizeText("น\u0E4D\u0E49าใส"));
    expect(normalizeText("กำไร")).toBe(normalizeText("ก\u0E4Dาไร"));
    // Tone mark before Nikhahit + Sara Aa
    expect(normalizeText("น้ำ")).toBe(normalizeText("น\u0E49\u0E4Dา"));
    // Sara Am before tone mark ("นำ้" U+0E19 U+0E33 U+0E49) and Nikhahit + Sara Aa + tone ("นํา้")
    expect(normalizeText("น้ำ")).toBe(normalizeText("น\u0E33\u0E49"));
    expect(normalizeText("น้ำ")).toBe(normalizeText("น\u0E4D\u0E32\u0E49"));
  });

  it("normalizes double Sara E to Sara Ae", () => {
    expect(normalizeText("เเมว")).toBe("แมว");
    expect(normalizeText("เเต่")).toBe("แต่");
  });

  it("strips zero-width and invisible characters", () => {
    expect(normalizeText("กรุง\u200Bเทพ\u200Cมหา\u200Dนคร\uFEFF")).toBe(
      "กรุงเทพมหานคร",
    );
    expect(normalizeText("full\u00ADtext")).toBe("fulltext");
  });

  it("reorders misplaced Thai tone marks typed before upper/lower vowels", () => {
    // ่ + ิ -> ิ + ่
    expect(normalizeText("ก\u0E48\u0E34ง")).toBe("ก\u0E34\u0E48ง");
  });

  it("applies Unicode NFC, lowercasing, and apostrophe normalization for English", () => {
    expect(normalizeText("Café")).toBe(normalizeText("Cafe\u0301"));
    expect(normalizeText("TypeScript FST")).toBe("typescript fst");
    expect(normalizeText("Don’t")).toBe("don't");
    expect(normalizeText("‘quoted’")).toBe("'quoted'");
  });

  it("folds Thai digits (๐-๙) to ASCII digits (0-9)", () => {
    expect(normalizeText("พ.ศ. ๒๕๖๗ ราคา ๑,๐๙๐ บาท")).toBe(
      "พ.ศ. 2567 ราคา 1,090 บาท",
    );
  });

  it("caps stacked combining marks before NFC to avoid quadratic DoS", () => {
    const hostile = `a${"\u0301\u0327".repeat(20_000)}`;
    const t0 = performance.now();
    const out = normalizeText(hostile);
    const dt = performance.now() - t0;
    expect(out.length).toBeLessThanOrEqual(10);
    expect(dt).toBeLessThan(200);
  });
});

describe("tokenizeText", () => {
  it("segments Thai, English, and mixed text via Intl.Segmenter", () => {
    const tokens = tokenizeText(
      normalizeText("ระบบค้นหา Full-Text ภาษาไทยและ English เร็วมาก!"),
    );
    expect(tokens).toContain("ระบบ");
    expect(tokens).toContain("ค้นหา");
    expect(tokens).toContain("full");
    expect(tokens).toContain("text");
    expect(tokens).toContain("english");
    // Punctuation should be excluded
    expect(tokens).not.toContain("!");
    expect(tokens).not.toContain("-");
  });

  it("respects stopwords, minTokenLength, and maxTokenLength", () => {
    const tokens = tokenizeText("the quick a brown fox", {
      stopwords: new Set(["the"]),
      minTokenLength: 2,
    });
    expect(tokens).toEqual(["quick", "brown", "fox"]);

    const capped = tokenizeText("a".repeat(500), { maxTokenLength: 64 });
    expect(capped).toEqual(["a".repeat(64)]);

    const defaultCapped = tokenizeText("x".repeat(5000));
    expect(defaultCapped[0]?.length).toBe(128);
  });

  it("splits domains and colon-delimited identifiers consistently while preserving decimals", () => {
    expect(prepareForWordSegmentation("example.com")).toBe("example com");
    expect(prepareForWordSegmentation("node:fs")).toBe("node fs");
    expect(prepareForWordSegmentation("v1.2.3")).toBe("v1.2.3");
    expect(prepareForWordSegmentation("3.14")).toBe("3.14");
    expect(prepareForWordSegmentation("พ.ศ. 2567")).toBe("พ ศ  2567");

    expect(tokenizeText(normalizeText("example.com"))).toEqual([
      "example",
      "com",
    ]);
    expect(tokenizeText(normalizeText("node:fs"))).toEqual(["node", "fs"]);
    expect(tokenizeText(normalizeText("https://example.com/v1.2.3"))).toEqual([
      "https",
      "example",
      "com",
      "v1.2.3",
    ]);
    expect(tokenizeText(normalizeText("pi is 3.14"))).toEqual([
      "pi",
      "is",
      "3.14",
    ]);
  });

  it("recovers word-like Thai and CJK segments even if Intl.Segmenter sets isWordLike=false", () => {
    const fakeSegment = (
      segment: string,
      isWordLike: boolean,
    ): Intl.SegmentData => ({
      segment,
      index: 0,
      input: segment,
      isWordLike,
    });

    // Simulates Firefox ICU4X returning isWordLike: false on single-word Thai/CJK
    expect(isWordSegment(fakeSegment("ค้นหา", false))).toBe(true);
    expect(isWordSegment(fakeSegment("ทะเล", false))).toBe(true);
    expect(isWordSegment(fakeSegment("検索", false))).toBe(true);
    expect(isWordSegment(fakeSegment("2567", false))).toBe(true);

    // Non-word punctuation, whitespace, symbols, and emoji remain excluded
    expect(isWordSegment(fakeSegment(" ", false))).toBe(false);
    expect(isWordSegment(fakeSegment(".", false))).toBe(false);
    expect(isWordSegment(fakeSegment("_", false))).toBe(false);
    expect(isWordSegment(fakeSegment("🔥", false))).toBe(false);
    expect(isWordSegment(fakeSegment("", false))).toBe(false);
  });

  it("throws a clear error recommending options.tokenize when Intl.Segmenter is unavailable", async () => {
    const origSegmenter = Intl.Segmenter;
    vi.resetModules();
    try {
      Object.defineProperty(Intl, "Segmenter", {
        value: undefined,
        configurable: true,
        writable: true,
      });
      const freshText = await import("../src/text.js");
      expect(() => freshText.tokenizeText("hello")).toThrow(
        /Intl\.Segmenter is not available.*tokenize/i,
      );
    } finally {
      Object.defineProperty(Intl, "Segmenter", {
        value: origSegmenter,
        configurable: true,
        writable: true,
      });
      vi.resetModules();
    }
  });
});
