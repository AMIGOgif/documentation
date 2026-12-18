import { cpSync, mkdirSync } from "node:fs";

// tsc only emits .js — copy non-TypeScript assets into dist.
mkdirSync("dist/src/server", { recursive: true });
cpSync("src/server/public", "dist/src/server/public", { recursive: true });
console.log("copied src/server/public → dist/src/server/public");
