#!/usr/bin/env node
// CI guard: index.html must not preload heavy chunks and the entry must stay under the ceiling; run after vite build.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { checkBundleBudget } from "../src/utils/bundleBudget.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const distDir = process.argv[2] ?? join(__dirname, "..", "dist");
// A deliberate ceiling, edited only when the product accepts a larger entry. Growth per PR is judged by
// scripts/bundle-delta.mjs against the base commit, not by this number.
const ENTRY_CEILING_BYTES = 1_218_500;

const html = readFileSync(join(distDir, "index.html"), "utf8");
const gzipSizeOf = (asset) =>
  gzipSync(readFileSync(join(distDir, asset))).length;

const { assets, forbidden, gzipBytes, overBudget } = checkBundleBudget(html, gzipSizeOf, ENTRY_CEILING_BYTES);

console.log(`Entry assets: ${assets.length}, ${(gzipBytes / 1024).toFixed(0)} KB gzip (ceiling ${(ENTRY_CEILING_BYTES / 1024).toFixed(0)} KB)`);
for (const asset of assets) console.log(`  ${asset}`);

if (forbidden.length > 0) {
  console.error(`\nHeavy chunks preloaded by index.html:\n  ${forbidden.join("\n  ")}`);
}
if (overBudget) {
  console.error(`\nEntry payload ${gzipBytes} B gzip exceeds the ${ENTRY_CEILING_BYTES} B ceiling. The ceiling is raised only on purpose, in its own change; the entry-size-ok label does not apply to it.`);
}
process.exit(forbidden.length > 0 || overBudget ? 1 : 0);
