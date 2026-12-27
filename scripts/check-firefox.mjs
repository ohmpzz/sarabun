// Browser verification script for Playwright Firefox (SpiderMonkey + ICU4X).
// Verifies that single-word Thai/CJK queries (which previously failed when Firefox
// returned isWordLike: false), URL/colon tokenization, highlighting, and loading a
// Node-built binary index all work inside a real Firefox browser.
//
// Usage (in CI after `pnpm run build` and `playwright install firefox`):
//   node scripts/check-firefox.mjs /tmp/saraban-fixture.idx

import { readFileSync } from "node:fs";
import { firefox } from "playwright";

const fixturePath = process.argv[2];
if (!fixturePath) {
  throw new Error("Usage: node scripts/check-firefox.mjs <fixture-path>");
}

const bundleCode = readFileSync("dist/index.global.js", "utf8");
const fixtureBytes = Array.from(readFileSync(fixturePath));

async function verifyBrowser(name, browserType) {
  const browser = await browserType.launch();
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: bundleCode });

    const result = await page.evaluate((bytesArr) => {
      const saraban = globalThis.saraban;
      const bytes = new Uint8Array(bytesArr);
      const idx = saraban.loadIndex(bytes, { fields: ["title", "body"] });

      // Single-word Thai & CJK queries must NEVER be dropped (Firefox ICU4X isWordLike bug)
      const checks = [
        ["ค้นหา", "thai-1"],
        ["ทะเล", "thai-1"],
        ["example.com", "url-1"],
        ["node:fs", "url-1"],
        ["3.14", "url-1"],
        ["v1.2.3", "url-1"],
        ["検索", "cjk-1"],
      ];

      const failures = [];
      for (const [q, expectedId] of checks) {
        const hits = idx.search(q, { operator: "and", maxEditDistance: 0 });
        if (hits[0]?.id !== expectedId) {
          failures.push(
            `query "${q}" expected "${expectedId}", got "${hits[0]?.id ?? "NONE"}" (tokens=${JSON.stringify(saraban.tokenizeText(saraban.normalizeText(q)))})`,
          );
        }
      }

      const thaiHit = idx.search("ค้นหา", { maxEditDistance: 0 })[0];
      const highlighted = thaiHit
        ? saraban.highlight("ค้นหาข้อมูล", thaiHit)
        : "NO_HIT";
      if (!highlighted.includes("<mark>ค้นหา</mark>")) {
        failures.push(`expected <mark>ค้นหา</mark>, got ${highlighted}`);
      }

      return {
        segmenterMatch: idx.stats().segmenterMatch,
        failures,
      };
    }, fixtureBytes);

    if (result.failures.length > 0) {
      throw new Error(
        `${name} verification failed:\n  - ${result.failures.join("\n  - ")}`,
      );
    }
    console.log(
      `${name} browser check passed (segmenterMatch=${result.segmenterMatch}).`,
    );
  } finally {
    await browser.close();
  }
}

await verifyBrowser("Firefox", firefox);
