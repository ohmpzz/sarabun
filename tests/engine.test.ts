import { describe, expect, it, vi } from "vitest";
import * as publicApi from "../src/index.js";
import {
  createIndex,
  createSnippet,
  highlight,
  loadIndex,
} from "../src/index.js";
import { forEachPosting, readPostingDf } from "../src/postings.js";
import { ByteWriter, crc32 } from "../src/varint.js";

const SAMPLE_DOCS = [
  {
    id: "blog-1",
    title: "สร้างระบบค้นหา Full-Text Search ภาษาไทยด้วย TypeScript",
    body: "บทความนี้สอนการสร้าง Search Engine ที่รองรับการตัดคำภาษาไทยและค้นหาคำพิมพ์ผิดได้เร็วมากในระดับมิลลิวินาที",
    tags: ["typescript", "search", "thai"],
  },
  {
    id: "blog-2",
    title: "คู่มือใช้งาน Cloudflare Workers และ Edge Runtime",
    body: "การนำแอปพลิเคชันขนาดเล็กไปรันบน Edge Runtime เพื่อให้โหลดไวและประหยัดหน่วยความจำ",
    tags: ["cloudflare", "edge", "performance"],
  },
  {
    id: "blog-3",
    title: "สูตรทำน้ำพริกอ่องและอาหารเหนือ",
    body: "วิธีทำน\u0E4D\u0E49าพริกอ่องรสเด็ด กินกับผักสด เเบบดั้งเดิมจากเชียงใหม่",
    tags: ["food", "thai"],
  },
  {
    id: "blog-4",
    title: "Understanding Finite State Transducers and BM25",
    body: "How finite state transducers compress term dictionaries and pair with Levenshtein automata for fast fuzzy matching.",
    tags: ["algorithms", "fst", "bm25"],
  },
];

describe("SearchIndex end-to-end", () => {
  it("indexes and searches Thai + English documents with BM25 and field boosting", () => {
    const index = createIndex({
      fields: ["title", "body", "tags"],
      boost: { title: 3, tags: 2, body: 1 },
    })
      .addAll(SAMPLE_DOCS)
      .build();

    // Exact Thai query
    const thaiHits = index.search("ระบบค้นหา ภาษาไทย");
    expect(thaiHits[0]?.id).toBe("blog-1");

    // Thai Sara Am & Sara Ae variant query ("น้ำพริก" / "แบบ")
    const variantHits = index.search("น้ำพริก แบบดั้งเดิม");
    expect(variantHits[0]?.id).toBe("blog-3");

    // English fuzzy query with typo & transposition ("trasnducers", "levenshtien")
    const fuzzyHits = index.search("trasnducers levenshtien");
    expect(fuzzyHits[0]?.id).toBe("blog-4");

    // Thai fuzzy query with typo ("มิลลิวินาทิ" -> "มิลลิวินาที")
    const thaiFuzzy = index.search("มิลลิวินาทิ");
    expect(thaiFuzzy[0]?.id).toBe("blog-1");
  });

  it("ranks exact matches above rare typos and prefix extensions (EN and Thai)", () => {
    // EN: 300 "house" docs vs 1 "mouse" doc
    const enBuilder = createIndex({ fields: ["body"] });
    for (let i = 0; i < 300; i++) {
      enBuilder.add({ id: `h-${String(i).padStart(3, "0")}`, body: "house" });
    }
    enBuilder.add({ id: "m-1", body: "mouse" });
    const enIndex = enBuilder.build();
    const enHits = enIndex.search("house", { limit: 5 });
    expect(enHits[0]?.id).toBe("h-000");
    expect(enHits.some((h) => h.id === "m-1")).toBe(false);
    const allEn = enIndex.search("house", { limit: 305 });
    expect(allEn[allEn.length - 1]?.id).toBe("m-1");
    expect((allEn[0]?.score ?? 0) > (allEn[allEn.length - 1]?.score ?? 0)).toBe(
      true,
    );

    // Thai: short Thai words (<=5 code points) default to exact under "auto",
    // while explicit maxEditDistance: 1 ranks exact matches above fuzzy variants.
    const thBuilder = createIndex({ fields: ["body"] });
    for (let i = 0; i < 100; i++) {
      thBuilder.add({ id: `k-${String(i).padStart(3, "0")}`, body: "กิน" });
    }
    thBuilder.add({ id: "d-1", body: "ดิน" });
    thBuilder.add({ id: "b-1", body: "บิน" });
    const thIndex = thBuilder.build();
    const autoThHits = thIndex.search("กิน", { limit: 105 });
    expect(autoThHits.length).toBe(100);
    const fuzzyThHits = thIndex.search("กิน", {
      maxEditDistance: 1,
      limit: 105,
    });
    expect(fuzzyThHits[0]?.id).toBe("k-000");
    expect(fuzzyThHits.slice(-2).map((h) => h.id)).toEqual(["b-1", "d-1"]);

    // Prefix: 300 "search" docs vs 1 "searchable" doc
    const pBuilder = createIndex({ fields: ["body"] });
    for (let i = 0; i < 300; i++) {
      pBuilder.add({ id: `e-${String(i).padStart(3, "0")}`, body: "search" });
    }
    pBuilder.add({ id: "p-1", body: "searchable" });
    const pIndex = pBuilder.build();
    const pHits = pIndex.search("search", {
      prefix: true,
      maxEditDistance: 0,
      limit: 305,
    });
    expect(pHits[0]?.id).toBe("e-000");
    expect(pHits[pHits.length - 1]?.id).toBe("p-1");
  });

  it("weights rare terms higher via IDF and applies index-time and query-time field boosts", () => {
    // IDF test: "common" appears in 20 docs, "rare" appears in 1 doc
    const idfBuilder = createIndex({ fields: ["body"] });
    for (let i = 0; i < 19; i++) {
      idfBuilder.add({ id: `c-${i}`, body: "common filler" });
    }
    idfBuilder.add({ id: "both-common", body: "common filler" });
    idfBuilder.add({ id: "only-rare", body: "rare filler" });
    const idfIndex = idfBuilder.build();

    const idfHits = idfIndex.search("common rare", { maxEditDistance: 0 });
    expect(idfHits[0]?.id).toBe("only-rare");
    expect((idfHits[0]?.score ?? 0) > (idfHits[1]?.score ?? 0)).toBe(true);

    // Boost test: identical length docs, term in title vs body
    const boostIndex = createIndex({
      fields: ["title", "body"],
      boost: { title: 4, body: 1 },
    })
      .add({ id: "in-title", title: "quantum", body: "alpha" })
      .add({ id: "in-body", title: "beta", body: "quantum" })
      .build();

    const defaultBoostHits = boostIndex.search("quantum", {
      maxEditDistance: 0,
    });
    expect(defaultBoostHits.map((h) => h.id)).toEqual(["in-title", "in-body"]);
    expect(
      (defaultBoostHits[0]?.score ?? 0) / (defaultBoostHits[1]?.score ?? 1),
    ).toBeCloseTo(4, 3);

    // Query-time boost override flips ranking
    const overrideHits = boostIndex.search("quantum", {
      maxEditDistance: 0,
      boost: { title: 1, body: 5 },
    });
    expect(overrideHits.map((h) => h.id)).toEqual(["in-body", "in-title"]);
  });

  it("supports operator AND, field restriction, filter predicate, and records all matched variants in hit.terms", () => {
    const index = createIndex({
      fields: ["title", "body", "tags"],
    })
      .addAll(SAMPLE_DOCS)
      .add({
        id: "variants",
        title: "Transducer and Transducers",
        body: "Working with transducer engines",
        tags: [],
      })
      .build();

    // AND requires both terms
    const andHits = index.search("typescript cloudflare", { operator: "and" });
    expect(andHits).toEqual([]);

    const andValid = index.search("typescript ภาษาไทย", { operator: "and" });
    expect(andValid.map((h) => h.id)).toEqual(["blog-1"]);

    // Field restriction: "cloudflare" is in title/tags of blog-2, not in body
    const bodyOnly = index.search("cloudflare", { fields: ["body"] });
    expect(bodyOnly).toEqual([]);

    // Filter predicate
    const filtered = index.search("thai", {
      filter: (id) => id !== "blog-1",
    });
    expect(filtered.map((h) => h.id)).toEqual(["blog-3"]);

    // hit.terms includes all matched variants for highlighting
    const variantHits = index.search("transduc", {
      prefix: true,
      maxEditDistance: 0,
    });
    const variantHit = variantHits.find((h) => h.id === "variants");
    expect(variantHit?.terms).toContain("transducer");
    expect(variantHit?.terms).toContain("transducers");
  });

  it("supports prefix search, fuzzy suggest without dropping exact words, and Thai/multi-word typeahead", () => {
    const index = createIndex({ fields: ["title", "body"] })
      .addAll(SAMPLE_DOCS)
      .add({
        id: "bkk",
        title: "กรุงเทพ และ กรุงเทพมหานคร และ เทคโนโลยี",
        body: "full text search engine",
      })
      .build();

    const hits = index.search("transduc", { prefix: true, maxEditDistance: 0 });
    expect(hits[0]?.id).toBe("blog-4");

    expect(index.suggest("type").map((s) => s.text)).toContain("typescript");
    // Unspaced Thai multi-token typeahead
    expect(index.suggest("ระบบค้น")).toEqual([
      { text: "ระบบค้นหา", documentFrequency: 1, distance: 0 },
    ]);
    // Single-token Thai compound prefix is still preserved without false concatenations
    expect(index.suggest("กรุงเท").map((s) => s.text)).toEqual([
      "กรุงเทพ",
      "กรุงเทพมหานคร",
    ]);
    // Multi-word English typeahead
    expect(index.suggest("full text sea").map((s) => s.text)).toContain(
      "full text search",
    );

    expect(index.hasTerm("TypeScript")).toBe(true);
    expect(index.hasTerm("nonexistentword")).toBe(false);

    // Fuzzy suggest must NOT drop exact match behind lexicographically earlier fuzzy words,
    // and ranks within the same edit distance by documentFrequency descending.
    const fuzzyBuilder = createIndex({ fields: ["body"] });
    for (let i = 0; i < 50; i++) {
      fuzzyBuilder.add({
        id: `a-${i}`,
        body: `aat${String(i).padStart(2, "0")}`,
      });
    }
    fuzzyBuilder.add({ id: "pop-1", body: "cat" });
    fuzzyBuilder.add({ id: "pop-2", body: "cat" });
    fuzzyBuilder.add({ id: "pop-3", body: "cat" });
    fuzzyBuilder.add({ id: "exact", body: "bat" });
    const fuzzyIndex = fuzzyBuilder.build();
    const fuzzySug = fuzzyIndex.suggest("bat", {
      maxEditDistance: 1,
      limit: 5,
    });
    expect(fuzzySug[0]).toEqual({
      text: "bat",
      documentFrequency: 1,
      distance: 0,
    });
    expect(fuzzySug[1]).toEqual({
      text: "cat",
      documentFrequency: 3,
      distance: 1,
    });
    expect(fuzzySug.length).toBe(5);
  });

  it("handles 5,000-char tokens safely without stack overflow", () => {
    const idx = createIndex({ fields: ["body"] })
      .add({ id: "1", body: "a".repeat(5000) })
      .build();
    expect(idx.suggest("a")).toEqual([
      { text: "a".repeat(128), documentFrequency: 1, distance: 0 },
    ]);
    expect(idx.suggest("a", { maxEditDistance: 1 })).toEqual([
      { text: "a".repeat(128), documentFrequency: 1, distance: 0 },
    ]);
  });

  it("persists stopwords & token bounds, enforces custom functions on load, and isolates Node Buffers", () => {
    const built = createIndex({
      fields: ["title", "body", "tags"],
      boost: { title: 2.5, body: 1, tags: 1.5 },
      stopwords: ["the", "and"],
      minTokenLength: 2,
    })
      .addAll(SAMPLE_DOCS)
      .add({ id: "sw", title: "the house and a dog", body: "" })
      .build();

    const bytes = built.toBytes();
    const loaded = loadIndex(bytes);

    expect(loaded.stats()).toEqual(built.stats());
    expect(loaded.stats().segmenterMatch).toBe(true);
    expect(loaded.search("ระบบค้นหา typescript")).toEqual(
      built.search("ระบบค้นหา typescript"),
    );
    expect(loaded.search("trasnducers")).toEqual(built.search("trasnducers"));

    // Stopwords & minTokenLength automatically restored without passing options again
    expect(
      loaded.search("the house a", { operator: "and" }).map((h) => h.id),
    ).toEqual(["sw"]);

    // Node Buffer input (whose .slice() returns a shared view) must be copied, not shared
    const nodeBufferCtor = (
      globalThis as {
        Buffer?: { from(input: Uint8Array): Uint8Array };
      }
    ).Buffer;
    const nodeBuf =
      nodeBufferCtor !== undefined
        ? nodeBufferCtor.from(bytes)
        : new Uint8Array(bytes);
    const fromBuf = loadIndex(nodeBuf);
    nodeBuf.fill(0);
    expect(fromBuf.search("typescript").map((h) => h.id)).toEqual(["blog-1"]);
    const exported = fromBuf.toBytes();
    exported.fill(0);
    expect(fromBuf.search("typescript").map((h) => h.id)).toEqual(["blog-1"]);

    // Custom normalize / tokenize flags enforced on loadIndex
    const customNorm = (s: string) => s.toLowerCase();
    const customTok = (s: string) => s.split(/\s+/).filter(Boolean);

    const customNormBytes = createIndex({
      fields: ["body"],
      normalize: customNorm,
    })
      .add({ id: "1", body: "Hello World" })
      .build()
      .toBytes();
    expect(() => loadIndex(customNormBytes)).toThrow(/custom normalize/i);
    expect(
      loadIndex(customNormBytes, { normalize: customNorm }).search("hello")[0]
        ?.id,
    ).toBe("1");

    const customTokBytes = createIndex({
      fields: ["body"],
      tokenize: customTok,
    })
      .add({ id: "1", body: "Hello World" })
      .build()
      .toBytes();
    expect(() => loadIndex(customTokBytes)).toThrow(/custom tokenize/i);
    expect(
      loadIndex(customTokBytes, { tokenize: customTok }).search("world")[0]?.id,
    ).toBe("1");
  });

  it("accepts plain TypeScript interfaces and objects with extra non-indexed properties", () => {
    interface Post {
      id: string;
      title: string;
      body: string;
    }
    interface Product {
      id: string;
      name: string;
      inStock: boolean;
      price: number;
    }

    const post: Post = { id: "p1", title: "Hello", body: "TypeScript" };
    const postIdx = createIndex({ fields: ["title", "body"] })
      .add(post)
      .build();
    expect(postIdx.search("typescript")[0]?.id).toBe("p1");

    const products: Product[] = [
      { id: "sku-1", name: "กาแฟดริป", inStock: true, price: 250 },
    ];
    const prodIdx = createIndex({ fields: ["name"] })
      .addAll(products)
      .build();
    expect(prodIdx.search("กาแฟ")[0]?.id).toBe("sku-1");
  });

  it("rejects corrupted snapshots, every single-bit flip, unknown flags, and OOM headers", () => {
    expect(() => createIndex({ fields: [] })).toThrow();
    expect(() => createIndex({ fields: ["a", "a"] })).toThrow();

    const builder = createIndex({ fields: ["title"] });
    builder.add({ id: "1", title: "hello" });
    expect(() => builder.add({ id: "1", title: "dup" })).toThrow();

    expect(() => loadIndex(new Uint8Array(10))).toThrow();
    expect(() => loadIndex(new Uint8Array(64))).toThrow();

    const bytes = createIndex({ fields: ["title", "body"] })
      .add({ id: "1", title: "hello world", body: "finite state transducer" })
      .add({ id: "2", title: "thai", body: "ระบบค้นหาภาษาไทย" })
      .build()
      .toBytes();

    // Every single-bit flip anywhere in the binary file must be caught by CRC-32
    for (let i = 0; i < bytes.length; i++) {
      for (let bit = 0; bit < 8; bit++) {
        const mutated = new Uint8Array(bytes);
        mutated[i] = (mutated[i] ?? 0) ^ (1 << bit);
        expect(() => loadIndex(mutated)).toThrow();
      }
    }

    // Unknown flags bit (even with recomputed valid CRC-32) must be rejected
    const withUnknownFlag = new Uint8Array(bytes);
    const flagView = new DataView(withUnknownFlag.buffer);
    flagView.setUint16(6, 1 << 8, true);
    flagView.setUint32(
      withUnknownFlag.length - 4,
      crc32(withUnknownFlag, 0, withUnknownFlag.length - 4),
      true,
    );
    expect(() => loadIndex(withUnknownFlag)).toThrow(
      /Unsupported saraban index flags/i,
    );

    // Crafted OOM header (huge docCount with recomputed valid CRC-32) must be rejected before allocating
    const oomBuf = new Uint8Array(bytes);
    const oomView = new DataView(oomBuf.buffer);
    oomView.setUint32(8, 100_000_000, true);
    oomView.setUint32(
      oomBuf.length - 4,
      crc32(oomBuf, 0, oomBuf.length - 4),
      true,
    );
    expect(() => loadIndex(oomBuf)).toThrow(/exceeds document table size/i);

    // Mismatched segmenter fingerprint (with valid CRC-32) loads non-fatally and reports segmenterMatch: false
    const mismatchBuf = new Uint8Array(bytes);
    const mismatchView = new DataView(mismatchBuf.buffer);
    // Header (26B) + meta ("title": 1+5+8=14B, "body": 1+4+8=13B) = 53B
    const textCfgOffset = 26 + 14 + 13;
    // Inside text config: minTokenLength (1B varint=1), maxTokenLength (2B varint=128), then 4B segmenterFingerprint
    const fpOffset = textCfgOffset + 3;
    mismatchView.setUint32(
      fpOffset,
      (mismatchView.getUint32(fpOffset, true) ^ 0xdeadbeef) >>> 0,
      true,
    );
    mismatchView.setUint32(
      mismatchBuf.length - 4,
      crc32(mismatchBuf, 0, mismatchBuf.length - 4),
      true,
    );
    const defaultWarnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const mismatched = loadIndex(mismatchBuf);
    expect(mismatched.stats().segmenterMatch).toBe(false);
    expect(defaultWarnSpy).toHaveBeenCalledTimes(1);
    defaultWarnSpy.mockRestore();

    const ignoreWarnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    loadIndex(mismatchBuf, { onSegmenterMismatch: "ignore" });
    expect(ignoreWarnSpy).not.toHaveBeenCalled();
    ignoreWarnSpy.mockRestore();

    expect(() =>
      loadIndex(mismatchBuf, { onSegmenterMismatch: "throw" }),
    ).toThrow(/Intl\.Segmenter/i);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    loadIndex(mismatchBuf, { onSegmenterMismatch: "warn" });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();

    // Unsupported normalizerVersion must be rejected
    const badNormBuf = new Uint8Array(bytes);
    const badNormView = new DataView(badNormBuf.buffer);
    const normVerOffset = textCfgOffset + 7; // minTok(1) + maxTok(2) + fp(4)
    badNormBuf[normVerOffset] = 99;
    badNormView.setUint32(
      badNormBuf.length - 4,
      crc32(badNormBuf, 0, badNormBuf.length - 4),
      true,
    );
    expect(() => loadIndex(badNormBuf)).toThrow(
      /Unsupported saraban normalizer version/i,
    );
  });

  it("averages sparse fields over documents containing the field", () => {
    const builder = createIndex({
      fields: ["title", "body", "tags"],
      boost: { title: 2, tags: 3, body: 1 },
    });
    builder.add({
      id: "tagged-doc",
      title: "Other topic",
      body: "Unrelated content with several words",
      tags: ["rust", "wasm", "perf"],
    });
    builder.add({
      id: "body-doc",
      title: "Other topic",
      body: "This article mentions rust in the body text",
    });
    for (let i = 0; i < 498; i++) {
      builder.add({
        id: `filler-${i}`,
        title: `Filler ${i}`,
        body: `Standard body text for filler document ${i}`,
      });
    }
    const idx = builder.build();
    const hits = idx.search("rust", { maxEditDistance: 0 });
    expect(hits[0]?.id).toBe("tagged-doc");
    expect((hits[0]?.score ?? 0) > (hits[1]?.score ?? 0)).toBe(true);
  });

  it("ranks exact matches above typos regardless of document length", () => {
    const idx = createIndex({ fields: ["body"] })
      .add({ id: "typo-short", body: "serach" })
      .add({
        id: "exact-long",
        body: "This is a much longer document explaining how full text search works across many detailed paragraphs and indexing examples.",
      })
      .add({ id: "pad1", body: "alpha beta gamma delta" })
      .build();
    const hits = idx.search("search");
    expect(hits.map((h) => h.id)).toEqual(["exact-long", "typo-short"]);
  });

  it("caps short typeahead prefix edit distance and applies conservative Thai auto fuzzy", () => {
    const idx = createIndex({ fields: ["body"] })
      .add({ id: "1", body: "apple banana" })
      .add({ id: "2", body: "orange mango" })
      .add({ id: "3", body: "typescript transducer" })
      .add({ id: "khao-news", body: "อ่านข่าวประจำวัน" })
      .add({ id: "moo-pig", body: "หมูกรอบอร่อยมาก" })
      .add({ id: "algo", body: "อัลกอริทึมการค้นหา" })
      .build();

    // Short 1-char typeahead with explicit d=1 must NOT match unrelated words
    const tHits = idx.search("t", { prefix: true, maxEditDistance: 1 });
    expect(tHits.map((h) => h.id)).toEqual(["3"]);

    // Short Thai words must not false-match minimal pairs under "auto"
    expect(idx.search("ข้าว")).toEqual([]);
    expect(idx.search("หมา")).toEqual([]);

    // Long Thai typo still matches under "auto"
    expect(idx.search("อัลกอริทิม")[0]?.id).toBe("algo");
  });

  it("supports prefix: 'last', weights, Thai numerals, and index.highlight()/createSnippet()", () => {
    const idx = createIndex({ fields: ["title", "body"] })
      .add({
        id: "p1",
        title: "Cloudflare Workers 2567",
        body: "ประกาศ พ.ศ. ๒๕๖๗ บน Cloudflare Workers",
      })
      .add({
        id: "p2",
        title: "Clouded Working",
        body: "Something else entirely",
      })
      .build();

    // prefix: "last" requires exact "cloudflare" and prefix "work" -> matches p1 only, not p2
    const lastPrefixHits = idx.search("cloudflare work", {
      prefix: "last",
      operator: "and",
      maxEditDistance: 0,
    });
    expect(lastPrefixHits.map((h) => h.id)).toEqual(["p1"]);

    // weights.fuzzy = 0 excludes fuzzy-only hits
    const noFuzzy = idx.search("cloudflar", {
      maxEditDistance: 1,
      weights: { fuzzy: 0 },
    });
    expect(noFuzzy).toEqual([]);

    // Thai numeral folding + standalone highlight(text, hit) / createSnippet(text, hit)
    const numHits = idx.search("2567", { maxEditDistance: 0 });
    expect(numHits[0]?.id).toBe("p1");
    if (numHits[0] !== undefined) {
      expect(highlight("ประกาศ พ.ศ. ๒๕๖๗", numHits[0])).toBe(
        "ประกาศ พ.ศ. <mark>๒๕๖๗</mark>",
      );
      expect(createSnippet("ประกาศ พ.ศ. ๒๕๖๗", numHits[0])).toBe(
        "ประกาศ พ.ศ. <mark>๒๕๖๗</mark>",
      );
    }

    // highlight() supports custom normalize & tokenize options
    const customNorm = (s: string) => s.toLowerCase();
    const customTok = (s: string) => s.split("|").filter(Boolean);
    const customIdx = createIndex({
      fields: ["body"],
      normalize: customNorm,
      tokenize: customTok,
    })
      .add({ id: "c1", body: "Alpha|Beta-Gamma|Delta" })
      .build();
    const customHit = customIdx.search("beta-gamma", { maxEditDistance: 0 })[0];
    expect(customHit?.id).toBe("c1");
    if (customHit !== undefined) {
      expect(
        highlight("Alpha|Beta-Gamma|Delta", customHit, {
          normalize: customNorm,
          tokenize: customTok,
        }),
      ).toBe("Alpha|<mark>Beta-Gamma</mark>|Delta");
    }
  });

  it("keeps IndexBuilder.add() atomic on throw and prevents BOM/surrogate ID spoofing", () => {
    let calls = 0;
    const builder = createIndex({
      fields: ["title", "body"],
      tokenize: (t) => {
        calls++;
        if (calls === 4) throw new Error("tokenizer failed");
        return t.split(/\s+/).filter(Boolean);
      },
    });
    builder.add({ id: "doc-1", title: "a", body: "b c d" });
    expect(() =>
      builder.add({ id: "doc-2", title: "e f", body: "boom" }),
    ).toThrow(/tokenizer failed/);
    builder.add({ id: "doc-3", title: "g h i j", body: "k l m n o" });

    const recovered = builder.build();
    const clean = createIndex({ fields: ["title", "body"] })
      .add({ id: "doc-1", title: "a", body: "b c d" })
      .add({ id: "doc-3", title: "g h i j", body: "k l m n o" })
      .build();
    expect(recovered.stats().documentCount).toBe(2);
    expect(recovered.search("k", { maxEditDistance: 0 })).toEqual(
      clean.search("k", { maxEditDistance: 0 }),
    );

    // BOM ID is preserved verbatim (does not spoof "post-1"), lone surrogates rejected
    const idIdx = createIndex({ fields: ["title"] })
      .add({ id: "post-1", title: "legit" })
      .add({ id: "\uFEFFpost-1", title: "bom" })
      .build();
    const reloaded = loadIndex(idIdx.toBytes());
    expect(reloaded.search("bom")[0]?.id).toBe("\uFEFFpost-1");
    expect(reloaded.search("legit")[0]?.id).toBe("post-1");

    expect(() =>
      createIndex({ fields: ["title"] }).add({ id: "\uD800bad", title: "x" }),
    ).toThrow(/surrogate/i);
  });

  it("validates options, unknown fields, loadIndex fields schema, and crafted postings", () => {
    expect(() =>
      createIndex({
        fields: ["title"],
        boost: { unknown: 2 } as Record<string, number>,
      }),
    ).toThrow(/Unknown field/i);

    const idx = createIndex({ fields: ["title", "body"] })
      .add({ id: "1", title: "hello", body: "world" })
      .build();

    expect(() => idx.search("hello", { limit: Number.NaN })).toThrow(
      RangeError,
    );
    expect(() => idx.search("hello", { limit: -1 })).toThrow(RangeError);
    expect(() => idx.search("hello", { limit: 1.5 })).toThrow(RangeError);
    expect(() => idx.search("hello", { operator: "AND" as "and" })).toThrow(
      RangeError,
    );
    expect(() =>
      idx.search("hello", { fields: ["missing" as "title"] }),
    ).toThrow(/Unknown field/i);
    expect(() =>
      idx.search("hello", { boost: { missing: 2 } as Record<string, number> }),
    ).toThrow(/Unknown field/i);
    expect(() => idx.search("hello", { weights: { fuzzy: 1.5 } })).toThrow(
      RangeError,
    );
    expect(() => idx.search("hello", { minScore: Number.NaN })).toThrow(
      RangeError,
    );
    expect(() => idx.suggest("he", { limit: Number.NaN })).toThrow(RangeError);
    expect(() => idx.suggest("he", { maxEditDistance: 3 as 2 })).toThrow(
      RangeError,
    );

    // loadIndex({ fields }) validates snapshot schema
    const bytes = idx.toBytes();
    const typed = loadIndex(bytes, { fields: ["title", "body"] });
    expect(typed.search("hello", { fields: ["title"] })[0]?.id).toBe("1");
    expect(() => loadIndex(bytes, { fields: ["title", "tags"] })).toThrow(
      /do not match expected fields/i,
    );

    // Bounds hostile query / suggest lengths quickly
    const bigQuery = Array.from({ length: 2000 }, (_, i) => `word${i}`).join(
      " ",
    );
    expect(idx.search(bigQuery)).toEqual([]);
    expect(idx.suggest("a".repeat(100_000), { maxEditDistance: 2 })).toEqual(
      [],
    );

    // Rejects corrupted postings with df > docCount or non-increasing docIds
    const w = new ByteWriter(32);
    w.writeVarint(5); // df = 5
    w.writeVarint(0); // docId = 0
    w.writeVarint(1); // tf = 1
    const badPostings = w.toUint8Array();
    expect(() => readPostingDf(badPostings, 0, 2)).toThrow(
      /exceeds documentCount/i,
    );
    expect(() =>
      forEachPosting(badPostings, 0, 1, () => {}, { docCount: 2 }),
    ).toThrow(/exceeds documentCount/i);

    const dupDocW = new ByteWriter(32);
    dupDocW.writeVarint(2); // df = 2
    dupDocW.writeVarint(0); // doc 0
    dupDocW.writeVarint(1); // tf 1
    dupDocW.writeVarint(0); // delta = 0 (invalid non-increasing!)
    dupDocW.writeVarint(1); // tf 1
    expect(() =>
      forEachPosting(dupDocW.toUint8Array(), 0, 1, () => {}, { docCount: 5 }),
    ).toThrow(/non-increasing docId/i);

    // Internal FST/Levenshtein primitives are no longer exported publicly
    expect("FstBuilder" in publicApi).toBe(false);
    expect("FstReader" in publicApi).toBe(false);
    expect("intersectFstLevenshtein" in publicApi).toBe(false);
    expect("damerauLevenshtein" in publicApi).toBe(false);
  });

  it("defensively copies ArrayBuffer input in loadIndex()", () => {
    const idx = createIndex({ fields: ["title"] })
      .add({ id: "1", title: "Cloudflare Workers ค้นหา" })
      .build();

    const bytes = idx.toBytes();
    const ab = bytes.buffer;
    const loaded = loadIndex(ab, { fields: ["title"] });
    expect(loaded.search("ค้นหา")[0]?.id).toBe("1");

    // Mutating the caller's ArrayBuffer must not corrupt the loaded SearchIndex
    new Uint8Array(ab).fill(0);
    expect(loaded.search("ค้นหา")[0]?.id).toBe("1");
    expect(loaded.search("workers")[0]?.id).toBe("1");
  });

  it("searches, suggests, and highlights domains and colon identifiers consistently", () => {
    const idx = createIndex({ fields: ["title", "body"] })
      .add({
        id: "doc-1",
        title: "Using node:fs with example.com",
        body: "Release v1.2.3 supports pi 3.14 and https://example.com/docs",
      })
      .build();

    const domainHits = idx.search("example.com", { operator: "and" });
    expect(domainHits[0]?.id).toBe("doc-1");
    expect(domainHits[0]?.terms).toEqual(
      expect.arrayContaining(["example", "com"]),
    );

    const modHits = idx.search("node:fs", { operator: "and" });
    const firstModHit = modHits[0];
    expect(firstModHit?.id).toBe("doc-1");
    expect(
      highlight("Using node:fs with example.com", firstModHit?.terms ?? []),
    ).toBe("Using <mark>node</mark>:<mark>fs</mark> with example.com");

    expect(idx.search("3.14")[0]?.id).toBe("doc-1");
    expect(idx.search("v1.2.3")[0]?.id).toBe("doc-1");
    expect(idx.suggest("node:f")[0]?.text).toBe("node:fs");
    expect(idx.suggest("visit example.co")[0]?.text).toBe("visit example.com");
  });

  it("handles Thai mid-word search-as-you-type with prefix: 'last'", () => {
    const idx = createIndex({ fields: ["title", "body"] })
      .add({
        id: "computer",
        title: "คอมพิวเตอร์ราคาประหยัด",
        body: "คู่มือเลือกซื้อคอมพิวเตอร์สำหรับนักพัฒนา",
      })
      .add({
        id: "bkk",
        title: "กรุงเทพมหานคร",
        body: "สถานที่ท่องเที่ยวในกรุงเทพมหานคร",
      })
      .add({
        id: "search-sys",
        title: "ระบบค้นหาภาษาไทย",
        body: "พัฒนาประสิทธิภาพของระบบค้นหา",
      })
      .build();

    // Partial Thai word split by Intl.Segmenter ("คอมพิ" -> "คอม"|"พิ") must still find "คอมพิวเตอร์"
    expect(
      idx.search("คอมพิ", { prefix: "last", operator: "and" }).map((h) => h.id),
    ).toEqual(["computer"]);
    expect(
      idx
        .search("ราคา คอมพิ", { prefix: "last", operator: "and" })
        .map((h) => h.id),
    ).toEqual(["computer"]);
    expect(
      idx
        .search("ซื้อคอมพิ", { prefix: "last", operator: "and" })
        .map((h) => h.id),
    ).toEqual(["computer"]);
    expect(
      idx.search("กรุงเท", { prefix: "last", operator: "and" }).map((h) => h.id),
    ).toEqual(["bkk"]);
    // Multi-word Thai phrase where prefix is the second word ("ระบบค้น" -> "ระบบ" + "ค้น*") still works
    expect(
      idx
        .search("ระบบค้น", { prefix: "last", operator: "and" })
        .map((h) => h.id),
    ).toEqual(["search-sys"]);
  });

  it("finds popular suggestions past the first 200 alphabetical terms", () => {
    const builder = createIndex({ fields: ["body"] });
    // Add 400 alphabetically earlier t-words with df=1
    for (let i = 0; i < 400; i++) {
      builder.add({
        id: `filler-${i}`,
        body: `taaa${String(i).padStart(4, "0")}`,
      });
    }
    // Add 30 docs with "typescript" (alphabetically much later than "taaa*")
    for (let i = 0; i < 30; i++) {
      builder.add({ id: `ts-${i}`, body: "typescript" });
    }
    const idx = builder.build();
    const suggestions = idx.suggest("t", { limit: 5 });
    expect(suggestions[0]).toEqual({
      text: "typescript",
      documentFrequency: 30,
      distance: 0,
    });
  });

  it("ranks relevant multi-term fuzzy matches above a single exact filler word", () => {
    const builder = createIndex({ fields: ["body"] });
    for (let i = 0; i < 30; i++) {
      builder.add({ id: `filler-${i}`, body: `the generic article ${i}` });
    }
    builder.add({
      id: "sourdough",
      body: "artisan sourdough fermentation guide",
    });
    const idx = builder.build();
    const hits = idx.search("the sourdoguh fermentatoin");
    expect(hits[0]?.id).toBe("sourdough");
  });

  it("preserves exact matches in multi-word AND queries with common + rare terms", () => {
    const builder = createIndex({ fields: ["body"] });
    const commonWords = Array.from({ length: 14 }, (_, i) => `commonword${i}`);
    const commonLine = commonWords.join(" ");
    for (let i = 0; i < 3000; i++) {
      builder.add({
        id: `d-${i}`,
        body: i === 2999 ? `${commonLine} uniquerareterm` : commonLine,
      });
    }
    const idx = builder.build();
    const hits = idx.search(`${commonLine} uniquerareterm`, {
      operator: "and",
    });
    expect(hits.map((h) => h.id)).toEqual(["d-2999"]);
  });

  it("warns when custom normalize or tokenize is passed for a built-in index", () => {
    const bytes = createIndex({ fields: ["body"] })
      .add({ id: "1", body: "hello world" })
      .build()
      .toBytes();

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    loadIndex(bytes, { normalize: (s) => s.toLowerCase() });
    loadIndex(bytes, { tokenize: (s) => s.split(/\s+/) });
    expect(warnSpy).toHaveBeenCalledTimes(2);
    warnSpy.mockRestore();
  });

  it("normalizes curly apostrophes identically for search and highlight", () => {
    const idx = createIndex({ fields: ["body"] })
      .add({ id: "1", body: "Don’t panic about search" })
      .build();
    const hits = idx.search("don't", { maxEditDistance: 0 });
    expect(hits[0]?.id).toBe("1");
    expect(highlight("Don’t panic about search", hits[0] ?? [])).toBe(
      "<mark>Don’t</mark> panic about search",
    );
  });

  it("completes partial Thai words after other words in suggest()", () => {
    const index = createIndex({ fields: ["t"] })
      .add({ id: "1", t: "เครื่องคอมพิวเตอร์ราคาถูก" })
      .build();
    for (const [query, lead] of [
      ["เครื่องคอมพิ", "เครื่อง"],
      ["ซื้อ คอมพิ", "ซื้อ "],
    ] as const) {
      expect(index.suggest(query)[0]?.text).toBe(`${lead}คอมพิวเตอร์`);
    }
  });

  it("applies prefix: 'last' to the word typed last, even if repeated or filtered", () => {
    const search = (index: ReturnType<typeof build>, query: string) =>
      index
        .search(query, { prefix: "last", maxEditDistance: 0 })
        .map((h) => h.id)
        .sort();
    const build = (tokenize?: (s: string) => string[]) =>
      createIndex({
        fields: ["t"],
        stopwords: ["the"],
        ...(tokenize ? { tokenize } : {}),
      })
        .addAll([
          { id: "js", t: "javascript" },
          { id: "guide", t: "guide" },
          { id: "guidelines", t: "guidelines" },
          { id: "cat", t: "cat" },
          { id: "category", t: "category" },
        ])
        .build();
    for (const index of [build(), build((s) => s.split(" "))]) {
      expect(search(index, "java guide java")).toEqual(["guide", "js"]);
      expect(search(index, "cat the")).toEqual(["cat"]);
    }
  });

  it("requires exact numbers under auto edit distance", () => {
    const index = createIndex({ fields: ["t"] })
      .addAll([
        { id: "a", t: "2566 1,000" },
        { id: "b", t: "2567 1,001" },
      ])
      .build();
    expect(index.search("2567").map((h) => h.id)).toEqual(["b"]);
    expect(index.search("1,000").map((h) => h.id)).toEqual(["a"]);
    expect(index.search("2567", { maxEditDistance: 1 })).toHaveLength(2);
  });

  it("finds and highlights words longer than maxTokenLength", () => {
    const word = "a".repeat(200);
    const index = createIndex({ fields: ["t"] })
      .add({ id: "1", t: word })
      .build();
    expect(index.hasTerm(word)).toBe(true);
    expect(highlight(word, index.search(word)[0] ?? [])).toBe(
      `<mark>${word}</mark>`,
    );
  });

  it("supports field names that exist on Object.prototype", () => {
    const index = createIndex({
      fields: ["constructor", "t"],
      boost: {} as never,
    })
      .add({ id: "1", t: "coffee", constructor: "tea" } as never)
      .build();
    const [hit] = index.search("tea", { boost: {} as never });
    expect(hit?.score).toBeGreaterThan(0);
  });
});
