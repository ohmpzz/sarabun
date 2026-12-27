import { cpSync, mkdirSync, writeFileSync } from "node:fs";

// Mirror native TypeScript 7 declarations for CommonJS consumers under NodeNext/Node16
mkdirSync("dist/types-cjs", { recursive: true });
cpSync("dist/types", "dist/types-cjs", { recursive: true });
writeFileSync("dist/types-cjs/package.json", '{"type":"commonjs"}\n');
