import { describe, expect, it } from "vitest";
import { createSnippet, findMatchRanges, highlight } from "../src/highlight.js";
import { normalizeText, tokenizeText } from "../src/text.js";

describe("highlight & createSnippet", () => {
  it("highlights Thai and English terms including Thai spelling variants", () => {
    const text =
      "วิธีทำน\u0E4D\u0E49าพริกอ่อง ดื่มน\u0E33\u0E49เย็น เเบบดั้งเดิม และ TypeScript";
    const result = highlight(text, ["น้ำ", "แบบ", "typescript"]);
    expect(result).toContain("<mark>น\u0E4D\u0E49า</mark>");
    expect(result).toContain("<mark>น\u0E33\u0E49</mark>");
    expect(result).toContain("<mark>เเบบ</mark>");
    expect(result).toContain("<mark>TypeScript</mark>");
  });

  it("highlights NFD accented text when matching NFC terms", () => {
    const nfd = "Cafe\u0301 latte and re\u0301sume\u0301";
    const result = highlight(nfd, ["café", "résumé"]);
    expect(result).toBe(
      "<mark>Cafe\u0301</mark> latte and <mark>re\u0301sume\u0301</mark>",
    );
  });

  it("escapes HTML by default in both highlight() and createSnippet()", () => {
    const html = `<img src=x onerror=alert(1)> <script>alert("xss")</script> search engine`;
    const highlighted = highlight(html, ["search"]);
    expect(highlighted).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(highlighted).toContain("&lt;script&gt;");
    expect(highlighted).toContain("<mark>search</mark>");
    expect(highlighted).not.toContain("<img");
    expect(highlighted).not.toContain("<script>");

    const longHtml = `${"prefix text ".repeat(15)}search <img src=x onerror=alert(1)> engine ${"suffix text ".repeat(15)}`;
    const snippet = createSnippet(longHtml, ["search"], { maxLength: 100 });
    expect(snippet).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(snippet).toContain("<mark>search</mark>");
    expect(snippet).not.toContain("<img");

    // Opt-out for plain-text rendering
    const unescaped = highlight("<b>search</b>", ["search"], {
      escapeHtml: false,
    });
    expect(unescaped).toBe("<b><mark>search</mark></b>");
  });

  it("extracts a centered contextual snippet around matched terms", () => {
    const longArticle =
      "บทนำของบทความยาวมากเกี่ยวกับการพัฒนาซอฟต์แวร์ในยุคปัจจุบัน ".repeat(5) +
      "หัวใจหลักคือการใช้ Finite State Transducer และ Levenshtein Automaton เพื่อค้นหาคำพิมพ์ผิด " +
      "ส่วนสรุปของบทความที่อธิบายการใช้งานจริงบนเว็บไซต์และแอปพลิเคชัน ".repeat(5);

    const snippet = createSnippet(longArticle, ["transducer", "levenshtein"], {
      maxLength: 100,
    });
    expect(snippet.startsWith("...")).toBe(true);
    expect(snippet.endsWith("...")).toBe(true);
    expect(snippet).toContain("<mark>Transducer</mark>");
    expect(snippet).toContain("<mark>Levenshtein</mark>");
  });

  it("returns exact match ranges in original text", () => {
    const ranges = findMatchRanges("Fast FST search", ["fst"]);
    expect(ranges).toEqual([{ start: 5, end: 8 }]);
  });

  it("highlights Thai digits when matching ASCII digit terms", () => {
    expect(highlight("ประกาศ พ.ศ. ๒๕๖๗ ฉบับใหม่", ["2567"])).toBe(
      "ประกาศ พ.ศ. <mark>๒๕๖๗</mark> ฉบับใหม่",
    );
  });

  it("handles hostile stacked combining marks in linear time", () => {
    const hostile = `search a${"\u0301\u0327".repeat(20_000)} end`;
    const t0 = performance.now();
    const out = highlight(hostile, ["search"]);
    const dt = performance.now() - t0;
    expect(out.startsWith("<mark>search</mark>")).toBe(true);
    expect(dt).toBeLessThan(200);
  });

  it("highlights overlapping custom n-gram/bigram tokens without skipping overlaps", () => {
    const bigrams = (s: string): string[] => {
      const chars = Array.from(s);
      const out: string[] = [];
      for (let i = 0; i < chars.length - 1; i++) {
        out.push((chars[i] ?? "") + (chars[i + 1] ?? ""));
      }
      return out;
    };

    const matchedTerms = bigrams("ค้นหา");
    expect(highlight("ระบบค้นหา", matchedTerms, { tokenize: bigrams })).toBe(
      "ระบบ<mark>ค้นหา</mark>",
    );
  });

  it("highlights domain names, colon identifiers, and decimals consistently", () => {
    expect(highlight("Visit example.com now", ["example", "com"])).toBe(
      "Visit <mark>example</mark>.<mark>com</mark> now",
    );
    expect(highlight("import from node:fs", ["node", "fs"])).toBe(
      "import from <mark>node</mark>:<mark>fs</mark>",
    );
    expect(highlight("pi = 3.14", ["3.14"])).toBe("pi = <mark>3.14</mark>");
  });

  it("runs createSnippet with a custom tokenizer even when Intl.Segmenter is unavailable", () => {
    const origSegmenter = Intl.Segmenter;
    const splitWords = (s: string): string[] => s.split(/\s+/).filter(Boolean);
    const longText = `${"alpha beta gamma ".repeat(12)}targetword ${"delta epsilon ".repeat(12)}`;

    try {
      Object.defineProperty(Intl, "Segmenter", {
        value: undefined,
        configurable: true,
        writable: true,
      });
      const snippet = createSnippet(longText, ["targetword"], {
        maxLength: 60,
        tokenize: splitWords,
      });
      expect(snippet).toContain("<mark>targetword</mark>");
    } finally {
      Object.defineProperty(Intl, "Segmenter", {
        value: origSegmenter,
        configurable: true,
        writable: true,
      });
    }
  });

  it("highlights every text whose own tokens are searched", () => {
    const alphabet = [
      ..."เแกนeAΣΟ ๒",
      ..."\u0E4D\u0E32\u0E33\u0E48\u0E49\u0E31\u0E34\u0E38\u0E47",
      ..."\u200B\u0301\u1112\u1161\u11AB",
      "😀",
      "İ",
    ];
    let seed = 1;
    const next = (): number => {
      seed = (seed * 48271) % 2147483647;
      return seed;
    };
    for (let i = 0; i < 5000; i++) {
      let text = "";
      for (let k = 0; k < 8; k++) text += alphabet[next() % alphabet.length];
      const tokens = tokenizeText(normalizeText(text));
      if (tokens.length === 0) continue;
      const ranges = findMatchRanges(text, tokens);
      expect(ranges.length, JSON.stringify(text)).toBeGreaterThan(0);
      for (const { start, end } of ranges) {
        expect(start).toBeLessThan(end);
        expect(end).toBeLessThanOrEqual(text.length);
      }
    }
    expect(highlight("เ\u200Bเบบ", ["แบบ"])).toBe("<mark>เ\u200Bเบบ</mark>");
    expect(highlight("ΟΔΟΣ", [normalizeText("ΟΔΟΣ")])).toBe(
      "<mark>ΟΔΟΣ</mark>",
    );
  });

  it("keeps the match in snippets of long URLs and rejects invalid maxLength", () => {
    for (const text of [
      `see https://example.com/${"abc.".repeat(40)}coffee for more information`,
      `${"x.".repeat(100)}coffee.${"y.".repeat(100)} end words`,
    ]) {
      expect(createSnippet(text, ["coffee"], { maxLength: 40 })).toContain(
        "<mark>coffee</mark>",
      );
    }
    for (const maxLength of [0, -5, Number.NaN]) {
      expect(() => createSnippet("coffee", ["coffee"], { maxLength })).toThrow(
        RangeError,
      );
    }
  });
});
