import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { gzipSync } from "node:zlib";

const require = createRequire(import.meta.url);

const expectedFiles = [
  "dist/index.js",
  "dist/search.js",
  "dist/highlight.js",
  "dist/index.cjs",
  "dist/search.cjs",
  "dist/highlight.cjs",
  "dist/index.umd.js",
  "dist/index.global.js",
  "dist/types/index.d.ts",
  "dist/types/search.d.ts",
  "dist/types/highlight.d.ts",
  "dist/types-cjs/index.d.ts",
];

function verifyApiSurface(api, label) {
  if (
    typeof api?.createIndex !== "function" ||
    typeof api?.loadIndex !== "function"
  ) {
    throw new Error(`${label} missing createIndex or loadIndex`);
  }
  if (
    "FstBuilder" in api ||
    "FstReader" in api ||
    "intersectFstLevenshtein" in api
  ) {
    throw new Error(`${label} unexpectedly exports internal FST primitives`);
  }
  const idx = api
    .createIndex({ fields: ["title", "body"] })
    .add({
      id: "smoke-1",
      title: "ทดสอบระบบค้นหา Full-Text พ.ศ. ๒๕๖๗",
      body: "รองรับภาษาไทยและอังกฤษแบบ Zero-dependency",
    })
    .build();
  const loaded = api.loadIndex(idx.toBytes(), { fields: ["title", "body"] });
  const hits = loaded.search("ค้นหา 2567");
  if (hits[0]?.id !== "smoke-1") {
    throw new Error(`${label} smoke test search failed`);
  }
  const sug = loaded.suggest("ค้น");
  if (sug[0]?.text !== "ค้นหา" || sug[0]?.documentFrequency !== 1) {
    throw new Error(`${label} smoke test suggest failed`);
  }
  const hl = api.highlight("ทดสอบระบบค้นหา พ.ศ. ๒๕๖๗", hits[0]);
  if (!hl.includes("<mark>ค้นหา</mark>") || !hl.includes("<mark>๒๕๖๗</mark>")) {
    throw new Error(`${label} smoke test highlight failed: ${hl}`);
  }
  return idx.toBytes();
}

console.log("Checking built dist artifacts...");
for (const file of expectedFiles) {
  const st = statSync(file);
  if (st.size === 0) {
    throw new Error(`Built file is empty: ${file}`);
  }
  const raw = readFileSync(file);
  const gz = gzipSync(raw);
  console.log(
    `  ${file.padEnd(28)} ${(raw.length / 1024).toFixed(2)} KB raw | ${(gz.length / 1024).toFixed(2)} KB gzip`,
  );
}

// 1. Verify ESM full entry & subpath entries
const esm = await import("../dist/index.js");
const sampleBytes = verifyApiSurface(esm, "ESM");

const esmSearch = await import("../dist/search.js");
if ("createIndex" in esmSearch || "highlight" in esmSearch) {
  throw new Error("saraban/search unexpectedly exports builder or highlight");
}
if (esmSearch.loadIndex(sampleBytes).search("ค้นหา")[0]?.id !== "smoke-1") {
  throw new Error("ESM saraban/search failed");
}

const esmHighlight = await import("../dist/highlight.js");
if ("loadIndex" in esmHighlight || "createIndex" in esmHighlight) {
  throw new Error("saraban/highlight unexpectedly exports index APIs");
}
if (esmHighlight.highlight("ระบบค้นหา", ["ค้นหา"]) !== "ระบบ<mark>ค้นหา</mark>") {
  throw new Error("ESM saraban/highlight failed");
}

// Verify tree-shaking isolation on CJS subpath bundles & unbundled ESM entry graph
const searchCjs = readFileSync("dist/search.cjs", "utf8");
if (
  searchCjs.includes("Cannot insert into a finished FstBuilder") ||
  searchCjs.includes("IndexOptions.fields must contain") ||
  searchCjs.includes("&quot;")
) {
  throw new Error("dist/search.cjs leaked builder or highlight code");
}
const highlightCjs = readFileSync("dist/highlight.cjs", "utf8");
if (
  highlightCjs.includes("Invalid FST buffer") ||
  highlightCjs.includes("Invalid saraban index")
) {
  throw new Error("dist/highlight.cjs leaked FST or snapshot code");
}
const searchEsm = readFileSync("dist/search.js", "utf8");
if (
  searchEsm.includes("./builder.js") ||
  searchEsm.includes("./highlight.js")
) {
  throw new Error("dist/search.js imports builder or highlight");
}
const highlightEsm = readFileSync("dist/highlight.js", "utf8");
if (
  highlightEsm.includes("./fst.js") ||
  highlightEsm.includes("./search.js") ||
  highlightEsm.includes("./builder.js")
) {
  throw new Error("dist/highlight.js imports search or builder modules");
}

// 2. Verify CJS require (root + subpaths)
const cjs = require("../dist/index.cjs");
verifyApiSurface(cjs, "CJS");
const cjsSearch = require("../dist/search.cjs");
if (cjsSearch.loadIndex(sampleBytes).search("ค้นหา")[0]?.id !== "smoke-1") {
  throw new Error("CJS saraban/search failed");
}
const cjsHighlight = require("../dist/highlight.cjs");
if (cjsHighlight.highlight("ระบบค้นหา", ["ค้นหา"]) !== "ระบบ<mark>ค้นหา</mark>") {
  throw new Error("CJS saraban/highlight failed");
}

// 3. Verify UMD in a CommonJS environment
const umdCode = readFileSync("dist/index.umd.js", "utf8");
const cjsModule = { exports: {} };
vm.runInNewContext(umdCode, {
  module: cjsModule,
  exports: cjsModule.exports,
  Intl,
  TextEncoder,
  TextDecoder,
  console,
});
verifyApiSurface(cjsModule.exports, "UMD (CJS)");

// 4. Verify UMD via AMD define()
let amdExport;
const amdDefine = (deps, factory) => {
  const exportsObj = {};
  const args = Array.isArray(deps)
    ? deps.map((d) => (d === "exports" ? exportsObj : undefined))
    : [];
  const ret = factory(...args);
  amdExport = ret !== undefined ? ret : exportsObj;
};
amdDefine.amd = true;
vm.runInNewContext(umdCode, {
  define: amdDefine,
  Intl,
  TextEncoder,
  TextDecoder,
  console,
});
verifyApiSurface(amdExport, "UMD (AMD)");

// 5. Verify UMD via browser global
const umdGlobalSandbox = { Intl, TextEncoder, TextDecoder, console };
umdGlobalSandbox.globalThis = umdGlobalSandbox;
umdGlobalSandbox.self = umdGlobalSandbox;
vm.runInNewContext(umdCode, umdGlobalSandbox);
verifyApiSurface(umdGlobalSandbox.saraban, "UMD (Global)");

// 6. Verify IIFE global bundle
const iifeCode = readFileSync("dist/index.global.js", "utf8");
const iifeSandbox = { Intl, TextEncoder, TextDecoder, console };
iifeSandbox.globalThis = iifeSandbox;
vm.runInNewContext(iifeCode, iifeSandbox);
verifyApiSurface(iifeSandbox.saraban, "IIFE (Global)");

console.log(
  "All dist checks passed (ESM, CJS, subpaths, tree-shaking, UMD, IIFE, TypeScript 7 d.ts).",
);
