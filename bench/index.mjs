import { performance } from "node:perf_hooks";
import { gzipSync } from "node:zlib";
import { createIndex, loadIndex } from "../dist/index.js";

const THAI_TOPICS = [
  "ระบบค้นหา",
  "ฐานข้อมูล",
  "ภาษาไทย",
  "ประสิทธิภาพ",
  "บทความ",
  "ความปลอดภัย",
  "สถาปัตยกรรม",
  "โครงสร้างข้อมูล",
  "การบีบอัด",
  "อัลกอริทึม",
  "เว็บไซต์",
  "แอปพลิเคชัน",
  "หน่วยความจำ",
  "ความเร็ว",
  "นักพัฒนา",
  "เทคโนโลยี",
  "การออกแบบ",
  "เครื่องมือ",
  "เอกสาร",
  "การทำงาน",
];

const EN_TOPICS = [
  "typescript",
  "javascript",
  "search",
  "engine",
  "transducer",
  "levenshtein",
  "automaton",
  "compression",
  "varint",
  "delta",
  "ranking",
  "bm25",
  "cloudflare",
  "workers",
  "browser",
  "offline",
  "static",
  "documentation",
  "performance",
  "benchmark",
];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateDocs(count) {
  const rand = mulberry32(42);
  const docs = [];
  for (let i = 0; i < count; i++) {
    const t1 = THAI_TOPICS[Math.floor(rand() * THAI_TOPICS.length)];
    const t2 = THAI_TOPICS[Math.floor(rand() * THAI_TOPICS.length)];
    const e1 = EN_TOPICS[Math.floor(rand() * EN_TOPICS.length)];
    const e2 = EN_TOPICS[Math.floor(rand() * EN_TOPICS.length)];

    const bodyParts = [];
    for (let w = 0; w < 24; w++) {
      bodyParts.push(
        w % 2 === 0
          ? THAI_TOPICS[Math.floor(rand() * THAI_TOPICS.length)]
          : EN_TOPICS[Math.floor(rand() * EN_TOPICS.length)],
      );
    }
    // Add a few unique per-doc terms to simulate realistic blog vocabulary growth
    bodyParts.push(`post${i}`, `topic${i % 500}`, `บทความที่${i % 1000}`);

    docs.push({
      id: `doc-${i}`,
      title: `${t1} ${e1} และ ${t2} ${e2} #${i}`,
      body: bodyParts.join(" "),
    });
  }
  return docs;
}

function measureQuery(index, label, query, options, iterations = 100) {
  // Warmup
  for (let i = 0; i < 10; i++) index.search(query, options);

  const times = [];
  let hitCount = 0;
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    const res = index.search(query, options);
    const t1 = performance.now();
    times.push(t1 - t0);
    hitCount = res.length;
  }
  times.sort((a, b) => a - b);
  const p50 = times[Math.floor(times.length * 0.5)];
  const p95 = times[Math.floor(times.length * 0.95)];
  console.log(
    `  ${label.padEnd(28)} p50=${p50.toFixed(3)}ms | p95=${p95.toFixed(3)}ms | hits=${hitCount}`,
  );
}

for (const docCount of [5000, 15000]) {
  console.log(
    `\n=== Benchmark: ${docCount.toLocaleString()} Thai + English Articles ===`,
  );
  const docs = generateDocs(docCount);

  const tBuild0 = performance.now();
  const index = createIndex({
    fields: ["title", "body"],
    boost: { title: 2, body: 1 },
  })
    .addAll(docs)
    .build();
  const buildMs = performance.now() - tBuild0;

  const bytes = index.toBytes();
  const gz = gzipSync(bytes);
  const stats = index.stats();

  const tLoad0 = performance.now();
  const loaded = loadIndex(bytes);
  const loadMs = performance.now() - tLoad0;

  console.log(
    `  Build: ${buildMs.toFixed(1)}ms | Load: ${loadMs.toFixed(2)}ms | Terms: ${stats.termCount.toLocaleString()}`,
  );
  console.log(
    `  Index size: ${(bytes.byteLength / 1024).toFixed(1)} KB raw (${(gz.byteLength / 1024).toFixed(1)} KB gzip) | FST=${(stats.fstByteLength / 1024).toFixed(1)} KB | Postings=${(stats.postingsByteLength / 1024).toFixed(1)} KB`,
  );

  measureQuery(loaded, "Exact (Thai + EN)", "ระบบค้นหา typescript", {
    maxEditDistance: 0,
  });
  measureQuery(loaded, "Fuzzy d=1 (EN transposition)", "trasnducer", {
    maxEditDistance: 1,
  });
  measureQuery(loaded, "Fuzzy d=1 (Thai typo)", "อัลกอริทิม", {
    maxEditDistance: 1,
  });
  measureQuery(loaded, "Fuzzy d=2 (EN typo)", "levenshtien", {
    maxEditDistance: 2,
  });
  measureQuery(loaded, "Prefix autocomplete", "transduc", {
    maxEditDistance: 0,
    prefix: true,
  });
}
