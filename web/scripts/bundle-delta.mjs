#!/usr/bin/env node
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { entryAssets } from "../src/utils/bundleBudget.ts";
import { annotation, buildReport, diffReports, lazyAdvice, renderLazyMarkdown, renderMarkdown, REPORT_VERSION, withScriptAssets } from "../src/utils/bundleDelta.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
// Workflow-command data escaping, so a chunk path cannot end the annotation or start another command.
const escape = (text) => text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

function report(distDir, outFile) {
  const assets = entryAssets(readFileSync(join(distDir, "index.html"), "utf8")).map((a) => a.replace(/^\.\//, ""));
  const gzip = Object.fromEntries(assets.map((a) => [a, gzipSync(readFileSync(join(distDir, a))).length]));
  const modulesFile = join(__dirname, "..", ".bundle-report/entry-modules.json");
  if (!existsSync(modulesFile)) throw new Error("no entry-modules.json: build with ENTRY_REPORT=true");
  const raw = read(modulesFile);
  // Entry files get a key here too, but the filter below drops them.
  if (raw.lazy) raw.lazy = withScriptAssets(raw.lazy, readdirSync(join(distDir, "assets"), { recursive: true }).map((f) => `assets/${f}`));
  const lazyFiles = Object.keys(raw.lazy ?? {}).filter((f) => !(f in gzip) && existsSync(join(distDir, f)));
  const lazyGzip = Object.fromEntries(lazyFiles.map((f) => [f, gzipSync(readFileSync(join(distDir, f))).length]));
  const out = buildReport(raw, gzip, lazyGzip);
  writeFileSync(outFile, JSON.stringify(out));
  console.log(`entry ${out.total} B gzip (js ${out.js}, css ${out.css}), ${Object.keys(out.modules).length} modules, content sha ${out.dsContentSha.slice(0, 8) || "n/a"}`);
  if (out.lazy) console.log(`lazy ${out.lazy.total} B gzip in ${Object.keys(out.lazy.chunks).length} chunks, translation chunks ${out.lazy.localeTotal} B`);
}

function diff(baseFile, headFile) {
  let base = baseFile !== "-" && existsSync(baseFile) ? read(baseFile) : null;
  if (base && base.version !== REPORT_VERSION) {
    console.log(`::warning title=Entry bundle::The base report has format version ${JSON.stringify(base.version)}, this build writes ${REPORT_VERSION}; not compared.`);
    base = null;
  }
  const verdict = diffReports(base, read(headFile), JSON.parse(process.env.ENTRY_LABELS || "[]"));
  const { lazy } = verdict;
  const text = `${renderMarkdown(verdict)}\n\n${renderLazyMarkdown(lazy)}`;
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  if (verdict.status !== "pass") console.log(`::${verdict.status === "fail" ? "error" : "warning"} title=Entry bundle::${annotation(verdict)}`);
  for (const w of lazy.warnings) console.log(`::warning title=Lazy chunk::${escape(`${w.key} grew ${w.delta} B gzip.`)}`);
  if (lazy.status === "fail") console.log(`::error title=Lazy chunks::${escape(lazyAdvice(lazy))}`);
  process.exit(verdict.status === "fail" || lazy.status === "fail" ? 1 : 0);
}

const [mode, ...args] = process.argv.slice(2);
if (mode === "report") report(args[0] ?? join(__dirname, "..", "dist"), args[1] ?? join(__dirname, "..", ".bundle-report/report.json"));
else if (mode === "diff" && args.length === 2) diff(args[0], args[1]);
else {
  console.error("usage: bundle-delta.mjs report [dist] [out.json] | diff base.json|- head.json (reads ENTRY_LABELS, writes $GITHUB_STEP_SUMMARY)");
  process.exit(2);
}
