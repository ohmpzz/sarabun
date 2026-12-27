// Cross-runtime compatibility harness for Node.js, Bun, and Deno.
// Usage:
//   node scripts/check-cross-runtime.mjs --build /tmp/saraban-fixture.idx
//   bun  scripts/check-cross-runtime.mjs --verify /tmp/saraban-fixture.idx
//   deno run --allow-read scripts/check-cross-runtime.mjs --verify /tmp/saraban-fixture.idx

import {
  createIndex,
  highlight,
  loadIndex,
  normalizeText,
  tokenizeText,
} from "../dist/index.js";

const DOCS = [
  {
    id: "thai-1",
    title: "ระบบค้นหาภาษาไทยด้วย TypeScript",
    body: "เที่ยวทะเลและค้นหาข้อมูลเร็วมาก",
  },
  {
    id: "url-1",
    title: "Using node:fs and example.com",
    body: "Docs at https://example.com/docs/v1.2.3 with pi 3.14",
  },
  {
    id: "food-1",
    title: "สูตรทำน้ำพริกอ่อง พ.ศ. ๒๕๖๗",
    body: "วิธีทำน\u0E4D\u0E49าพริกอ่อง เเบบดั้งเดิม",
  },
  {
    id: "cjk-1",
    title: "日本語検索テスト",
    body: "検索エンジン",
  },
];

const EXPECTED_TOKENS = [
  ["example.com", ["example", "com"]],
  ["node:fs", ["node", "fs"]],
  [
    "https://example.com/docs/v1.2.3",
    ["https", "example", "com", "docs", "v1.2.3"],
  ],
  ["pi 3.14", ["pi", "3.14"]],
  ["ค้นหา", ["ค้นหา"]],
  ["ทะเล", ["ทะเล"]],
];

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Cross-runtime check failed: ${msg}`);
  }
}

function getArgs() {
  if (typeof Deno !== "undefined") return Deno.args;
  return process.argv.slice(2);
}

async function readBinaryFile(filePath) {
  if (typeof Deno !== "undefined") {
    return await Deno.readFile(filePath);
  }
  const { readFileSync } = await import("node:fs");
  return new Uint8Array(readFileSync(filePath));
}

async function writeBinaryFile(filePath, bytes) {
  if (typeof Deno !== "undefined") {
    await Deno.writeFile(filePath, bytes);
    return;
  }
  const { writeFileSync } = await import("node:fs");
  writeFileSync(filePath, bytes);
}

const [mode, fixturePath] = getArgs();
if (!mode || !fixturePath) {
  throw new Error(
    "Usage: check-cross-runtime.mjs <--build|--verify> <fixture-path>",
  );
}

if (mode === "--build") {
  const index = createIndex({ fields: ["title", "body"] })
    .addAll(DOCS)
    .build();
  await writeBinaryFile(fixturePath, index.toBytes());
  console.log(
    `Built cross-runtime fixture (${index.toBytes().byteLength} bytes) at ${fixturePath}`,
  );
} else if (mode === "--verify") {
  // 1. Verify token parity on punctuation & single-word Thai
  for (const [input, expected] of EXPECTED_TOKENS) {
    const actual = tokenizeText(normalizeText(input));
    assert(
      JSON.stringify(actual) === JSON.stringify(expected),
      `tokenize("${input}") expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }

  // 2. Load the Node-built binary index via both Uint8Array and ArrayBuffer
  const bytes = await readBinaryFile(fixturePath);
  const idx = loadIndex(bytes, { fields: ["title", "body"] });
  assert(
    idx.stats().segmenterMatch === true,
    "expected segmenterMatch === true across Node/Bun/Deno ICU4C runtimes",
  );

  // Also test ArrayBuffer defensive copy
  const abCopy = bytes.slice().buffer;
  const idxFromAb = loadIndex(abCopy, { fields: ["title", "body"] });
  new Uint8Array(abCopy).fill(0);

  const queries = [
    ["ค้นหา", "thai-1"],
    ["ทะเล", "thai-1"],
    ["example.com", "url-1"],
    ["node:fs", "url-1"],
    ["v1.2.3", "url-1"],
    ["3.14", "url-1"],
    ["น้ำพริกอ่อง 2567", "food-1"],
    ["検索", "cjk-1"],
  ];

  for (const [q, expectedId] of queries) {
    const hits = idx.search(q, { operator: "and", maxEditDistance: 0 });
    assert(
      hits[0]?.id === expectedId,
      `query "${q}" expected top hit "${expectedId}", got "${hits[0]?.id ?? "NONE"}"`,
    );
    const abHits = idxFromAb.search(q, { operator: "and", maxEditDistance: 0 });
    assert(
      abHits[0]?.id === expectedId,
      `ArrayBuffer query "${q}" expected "${expectedId}", got "${abHits[0]?.id ?? "NONE"}"`,
    );
  }

  // 3. Verify highlight and suggest parity
  const urlHit = idx.search("node:fs", { operator: "and" })[0];
  const highlighted = highlight("Using node:fs and example.com", urlHit);
  assert(
    highlighted === "Using <mark>node</mark>:<mark>fs</mark> and example.com",
    `unexpected highlight output: ${highlighted}`,
  );
  assert(
    idx.suggest("node:f")[0]?.text === "node:fs",
    `unexpected suggest("node:f"): ${JSON.stringify(idx.suggest("node:f"))}`,
  );

  const runtimeLabel =
    typeof Deno !== "undefined"
      ? `Deno ${Deno.version.deno}`
      : typeof Bun !== "undefined"
        ? `Bun ${Bun.version}`
        : `Node ${process.version}`;
  console.log(`Cross-runtime verification passed on ${runtimeLabel}.`);
} else {
  throw new Error(`Unknown mode: ${mode}`);
}
