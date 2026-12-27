import { defineConfig } from "tsdown";

const entries = {
  index: "src/index.ts",
  search: "src/search.ts",
  highlight: "src/highlight.ts",
};

export default defineConfig([
  // 1. Unbundled ESM for optimal module-level tree-shaking in all modern bundlers
  {
    entry: entries,
    format: "esm",
    unbundle: true,
    platform: "neutral",
    target: "es2020",
    dts: false,
    minify: false,
    sourcemap: true,
    clean: true,
    outExtensions: () => ({ js: ".js" }),
  },
  // 2. Self-contained, tree-shaken CJS per entry point (no shared chunk files)
  ...Object.entries(entries).map(([name, file]) => ({
    entry: { [name]: file },
    format: "cjs" as const,
    platform: "neutral" as const,
    target: "es2020" as const,
    dts: false,
    treeshake: true,
    minify: false,
    sourcemap: true,
    clean: false,
    outExtensions: () => ({ js: ".cjs" }),
  })),
  // 3. Minified browser IIFE global bundle (window.saraban)
  {
    entry: { index: "src/global.ts" },
    format: "iife",
    platform: "browser",
    target: "es2020",
    dts: false,
    minify: true,
    sourcemap: true,
    clean: false,
    outputOptions: { entryFileNames: "index.global.js" },
  },
  // 4. Minified UMD bundle (CJS / AMD / browser global)
  {
    entry: { index: "src/index.ts" },
    format: "umd",
    globalName: "saraban",
    platform: "browser",
    target: "es2020",
    dts: false,
    minify: true,
    sourcemap: true,
    clean: false,
    outputOptions: { entryFileNames: "index.umd.js" },
  },
]);
