import { performance } from "node:perf_hooks";
import { gzipSync } from "node:zlib";
import { createIndex, loadIndex } from "../dist/index.js";

let Fuse;
let MiniSearch;
let lunr;

try {
  ({ default: Fuse } = await import("fuse.js"));
  ({ default: MiniSearch } = await import("minisearch"));
  ({ default: lunr } = await import("lunr"));
} catch {
  console.error(
    "Missing benchmark dependencies. Run `pnpm --dir bench install` first.",
  );
  process.exit(1);
}

const CORE_THAI = [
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
];

const CORE_EN = [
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
];

const EN_SYLLABLES = [
  "al",
  "ar",
  "ba",
  "be",
  "bi",
  "ca",
  "ce",
  "co",
  "da",
  "de",
  "di",
  "el",
  "en",
  "er",
  "fa",
  "ge",
  "ha",
  "in",
  "ka",
  "la",
  "le",
  "ma",
  "me",
  "na",
  "ne",
  "on",
  "pa",
  "pe",
  "pro",
  "ra",
  "re",
  "sa",
  "se",
  "sub",
  "ta",
  "te",
  "ti",
  "to",
  "trans",
  "un",
  "va",
  "ver",
  "ze",
  "ing",
  "tion",
  "ment",
  "able",
];

const TH_PARTS = [
  "การ",
  "ความ",
  "ระบบ",
  "ข้อมูล",
  "เครือข่าย",
  "บริการ",
  "โปรแกรม",
  "เอกสาร",
  "ภาษา",
  "เนื้อหา",
  "มาตรฐาน",
  "เครื่องมือ",
  "โครงสร้าง",
  "พัฒนา",
  "ทดสอบ",
  "ออกแบบ",
  "วิเคราะห์",
  "จัดการ",
  "ประมวลผล",
  "เชื่อมต่อ",
  "ความปลอดภัย",
  "ประสิทธิภาพ",
  "ความเร็ว",
  "หน่วยความจำ",
  "เว็บไซต์",
  "มือถือ",
  "เซิร์ฟเวอร์",
  "คลาวด์",
  "ดัชนี",
  "ค้นหา",
  "คำศัพท์",
  "บทความ",
  "รายงาน",
  "คู่มือ",
  "ตัวอย่าง",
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

function buildRealisticVocab(rand) {
  const enSet = new Set(CORE_EN);
  while (enSet.size < 6000) {
    const parts = 2 + Math.floor(rand() * 3);
    let w = "";
    for (let k = 0; k < parts; k++) {
      w += EN_SYLLABLES[Math.floor(rand() * EN_SYLLABLES.length)];
    }
    enSet.add(w);
  }
  const thSet = new Set(CORE_THAI);
  for (let i = 0; i < TH_PARTS.length; i++) {
    for (let j = 0; j < TH_PARTS.length; j++) {
      if (i !== j) {
        thSet.add(`${TH_PARTS[i]}${TH_PARTS[j]}`);
      }
    }
  }
  return {
    en: Array.from(enSet),
    th: Array.from(thSet),
  };
}

function pickZipf(arr, rand) {
  const idx = Math.floor(arr.length * rand() ** 2.6);
  return arr[idx] ?? arr[0];
}

function generateArticles(count) {
  const rand = mulberry32(1337);
  const vocab = buildRealisticVocab(rand);
  const docs = [];
  for (let i = 0; i < count; i++) {
    const t1 = pickZipf(vocab.th, rand);
    const t2 = pickZipf(vocab.th, rand);
    const e1 = pickZipf(vocab.en, rand);
    const e2 = pickZipf(vocab.en, rand);

    const body = [];
    for (let w = 0; w < 36; w++) {
      body.push(
        w % 2 === 0 ? pickZipf(vocab.th, rand) : pickZipf(vocab.en, rand),
      );
    }
    if (i % 15 === 0) body.push("transducer", "อัลกอริทึม");
    body.push(`post${i}`);
    docs.push({
      id: `doc-${i}`,
      title: `${t1} ${e1} และ ${t2} ${e2} #${i}`,
      body: body.join(" "),
    });
  }
  return docs;
}

function medianMs(fn, iterations = 40) {
  for (let i = 0; i < 5; i++) fn();
  const times = [];
  let hits = 0;
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    hits = fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return { p50: times[Math.floor(times.length * 0.5)], hits };
}

const DOC_COUNT = 5000;
const docs = generateArticles(DOC_COUNT);

// 1. saraban
const tSaraban0 = performance.now();
const sarabanBuilt = createIndex({
  fields: ["title", "body"],
  boost: { title: 2, body: 1 },
})
  .addAll(docs)
  .build();
const sarabanBuildMs = performance.now() - tSaraban0;
const sarabanBytes = sarabanBuilt.toBytes();
const sarabanGzip = gzipSync(sarabanBytes).length;
const sarabanIdx = loadIndex(sarabanBytes);

console.log(
  `\n=== Competitor Benchmark (${DOC_COUNT.toLocaleString()} Zipfian Thai + English Articles, ${sarabanIdx.stats().termCount.toLocaleString()} unique terms) ===\n`,
);

// 2. MiniSearch
const tMini0 = performance.now();
const mini = new MiniSearch({
  fields: ["title", "body"],
  storeFields: ["id"],
});
mini.addAll(docs);
const miniBuildMs = performance.now() - tMini0;
const miniJson = Buffer.from(JSON.stringify(mini.toJSON()));
const miniGzip = gzipSync(miniJson).length;

// 3. Fuse.js
const tFuse0 = performance.now();
const fuse = new Fuse(docs, {
  keys: [
    { name: "title", weight: 2 },
    { name: "body", weight: 1 },
  ],
  threshold: 0.3,
  ignoreLocation: true,
});
const fuseBuildMs = performance.now() - tFuse0;
const fuseJson = Buffer.from(JSON.stringify(docs));
const fuseGzip = gzipSync(fuseJson).length;

// 4. lunr
const tLunr0 = performance.now();
const lunrIdx = lunr(function () {
  this.ref("id");
  this.field("title", { boost: 2 });
  this.field("body");
  for (const d of docs) this.add(d);
});
const lunrBuildMs = performance.now() - tLunr0;
const lunrJson = Buffer.from(JSON.stringify(lunrIdx.toJSON()));
const lunrGzip = gzipSync(lunrJson).length;

function fmtMetric(res) {
  return `${res.p50.toFixed(2)}ms (${res.hits} hits)`;
}

const rows = [
  {
    Engine: "saraban",
    "Build (ms)": sarabanBuildMs.toFixed(1),
    "Index Raw (KB)": (sarabanBytes.byteLength / 1024).toFixed(1),
    "Index Gzip (KB)": (sarabanGzip / 1024).toFixed(1),
    "EN Exact": fmtMetric(
      medianMs(
        () => sarabanIdx.search("transducer", { maxEditDistance: 0 }).length,
      ),
    ),
    "EN Fuzzy d=1 (swap)": fmtMetric(
      medianMs(
        () => sarabanIdx.search("trasnducer", { maxEditDistance: 1 }).length,
      ),
    ),
    "Thai Fuzzy d=1": fmtMetric(
      medianMs(
        () => sarabanIdx.search("อัลกอริทิม", { maxEditDistance: 1 }).length,
      ),
    ),
  },
  {
    Engine: "MiniSearch",
    "Build (ms)": miniBuildMs.toFixed(1),
    "Index Raw (KB)": (miniJson.byteLength / 1024).toFixed(1),
    "Index Gzip (KB)": (miniGzip / 1024).toFixed(1),
    "EN Exact": fmtMetric(medianMs(() => mini.search("transducer").length)),
    "EN Fuzzy d=1 (swap)": fmtMetric(
      medianMs(() => mini.search("trasnducer", { fuzzy: 1 }).length),
    ),
    "Thai Fuzzy d=1": fmtMetric(
      medianMs(() => mini.search("อัลกอริทิม", { fuzzy: 1 }).length),
    ),
  },
  {
    Engine: "Fuse.js",
    "Build (ms)": fuseBuildMs.toFixed(1),
    "Index Raw (KB)": (fuseJson.byteLength / 1024).toFixed(1),
    "Index Gzip (KB)": (fuseGzip / 1024).toFixed(1),
    "EN Exact": fmtMetric(medianMs(() => fuse.search("transducer").length, 10)),
    "EN Fuzzy d=1 (swap)": fmtMetric(
      medianMs(() => fuse.search("trasnducer").length, 10),
    ),
    "Thai Fuzzy d=1": fmtMetric(
      medianMs(() => fuse.search("อัลกอริทิม").length, 10),
    ),
  },
  {
    Engine: "lunr",
    "Build (ms)": lunrBuildMs.toFixed(1),
    "Index Raw (KB)": (lunrJson.byteLength / 1024).toFixed(1),
    "Index Gzip (KB)": (lunrGzip / 1024).toFixed(1),
    "EN Exact": fmtMetric(medianMs(() => lunrIdx.search("transducer").length)),
    "EN Fuzzy d=1 (swap)": fmtMetric(
      medianMs(() => lunrIdx.search("trasnducer~1").length),
    ),
    "Thai Fuzzy d=1": fmtMetric(
      medianMs(() => lunrIdx.search("อัลกอริทิม~1").length),
    ),
  },
];

console.table(rows);
