import { copyFileSync, mkdirSync } from "node:fs";

mkdirSync("demo/lib", { recursive: true });
copyFileSync("dist/index.global.js", "demo/lib/index.global.js");
copyFileSync("dist/index.global.js.map", "demo/lib/index.global.js.map");
console.log("Prepared demo/lib/index.global.js");
