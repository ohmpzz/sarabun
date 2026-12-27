import { createIndex } from "../dist/index.js";

const ARTICLES = [
  {
    id: "thai-fst",
    title: "Finite State Transducer สำหรับระบบค้นหาภาษาไทย",
    body: "การใช้งาน FST และ Levenshtein ช่วยบีบอัดคลังคำศัพท์และค้นหาคำพิมพ์ผิดได้เร็วในระดับมิลลิวินาที",
  },
  {
    id: "edge-workers",
    title: "Deploy Static Site และ Search บน Cloudflare Workers",
    body: "แนวทางการสร้างเว็บเอกสารแบบ Offline-first ที่โหลดไฟล์ดัชนีขนาดเล็กมารันบน Edge Runtime",
  },
  {
    id: "thai-food",
    title: "รวมสูตรอาหารไทย: ต้มยำกุ้ง และ น้ำพริกอ่อง",
    body: "วิธีทำน\u0E4D\u0E49าพริกอ่องและต้มยำกุ้งน้ำข้นเเบบต้นตำรับ พ.ศ. ๒๕๖๗",
  },
  {
    id: "bm25-ranking",
    title: "เจาะลึกสูตร BM25 สำหรับจัดอันดับผลลัพธ์การค้นหา",
    body: "อธิบายค่า IDF, Term Frequency Saturation และการปรับเทียบความยาวเอกสารใน Search Engine",
  },
  {
    id: "ts-zero-dep",
    title: "การเขียนไลบรารี TypeScript แบบ Zero-dependency",
    body: "เทคนิคการออกแบบ Bundle ขนาดเล็กและใช้ Web Standard API อย่าง Intl.Segmenter",
  },
];

const QUERIES = [
  { query: "ค้นหาภาษาไทย FST", expected: "thai-fst", type: "exact-mixed" },
  {
    query: "transdcuer levenshtien",
    expected: "thai-fst",
    type: "fuzzy-transposition",
  },
  { query: "Cloudflare Edge", expected: "edge-workers", type: "exact-en" },
  {
    query: "น้ำพริกอ่อง แบบต้นตำรับ 2567",
    expected: "thai-food",
    type: "thai-norm-digits",
  },
  {
    query: "มิลลิวินาทิ",
    expected: "thai-fst",
    type: "thai-long-typo-auto",
  },
  {
    query: "ต้มยำกุง",
    expected: "thai-food",
    type: "thai-short-typo-d1",
    options: { maxEditDistance: 1 },
  },
  { query: "จัดอันดับ BM25", expected: "bm25-ranking", type: "exact-mixed" },
  { query: "typescrpit segmenter", expected: "ts-zero-dep", type: "fuzzy-en" },
];

const index = createIndex({
  fields: ["title", "body"],
  boost: { title: 2.5, body: 1 },
})
  .addAll(ARTICLES)
  .build();

let mrrSum = 0;
let top1Hits = 0;

console.log("=== saraban Search Quality Evaluation ===\n");
for (const tc of QUERIES) {
  const hits = index.search(tc.query, { limit: 5, ...tc.options });
  const rankIdx = hits.findIndex((h) => h.id === tc.expected);
  const rr = rankIdx >= 0 ? 1 / (rankIdx + 1) : 0;
  mrrSum += rr;
  if (rankIdx === 0) top1Hits++;
  console.log(
    `[${tc.type.padEnd(20)}] "${tc.query}" -> top1=${hits[0]?.id ?? "NONE"} (expected=${tc.expected}, rank=${rankIdx >= 0 ? rankIdx + 1 : "MISS"})`,
  );
}

const mrr = mrrSum / QUERIES.length;
console.log(
  `\nSummary: Top-1 Accuracy = ${top1Hits}/${QUERIES.length} (${((top1Hits / QUERIES.length) * 100).toFixed(1)}%), MRR@5 = ${mrr.toFixed(3)}`,
);

if (mrr < 0.9) {
  process.exit(1);
}
