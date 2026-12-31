// Run: node --test scripts/select-ui-tests.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { select } from "./select-ui-tests.mjs";
import { gate, parseDiff } from "./changed-lines-coverage.mjs";

const repo = fs.mkdtempSync(path.join(os.tmpdir(), "select-ui-tests-"));
const git = (...a) =>
  execFileSync("git", ["-C", repo, ...a])
    .toString()
    .trim();
const write = (files) => {
  for (const [f, t] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    if (t == null) fs.rmSync(path.join(repo, f));
    else fs.writeFileSync(path.join(repo, f), t);
  }
};
const commit = () => {
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "c");
  return git("rev-parse", "HEAD");
};

const alias = `alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) }`;
const EN = {
  x: { hello: "Hello world", bye: "Goodbye" },
  y: { attr: "Edit item", dollar: "Delete item", glob: "Save item", tpl: "Close item" },
};
const FS_SPEC = "src/locales/keys.spec.ts";
const FS_HELPER_SPEC = "src/data.spec.ts";
// Specs other than the fs-reading ones, which every web/src change picks.
const graphSpecs = (r) => r.specs.filter((s) => s !== FS_SPEC && s !== FS_HELPER_SPEC);
git("init", "-q");
write({
  "README.md": "x",
  "web/vite.config.ts": alias,
  "web/vitest.config.ts": `${alias}\nsetupFiles: ['src/test/setup.ts'],`,
  "web/package.json": "{}",
  "web/src/test/setup.ts": `import { q } from "@/utils/q";\nimport i18n from "@/locales";`,
  "web/src/locales/index.ts": `const sec = import.meta.glob("./languages/security/*.json");`,
  "web/src/locales/languages/security/ko-KR.json": JSON.stringify({ siem: { nav: "Alerts" } }),
  "web/src/router.spec.ts": `import i18n from "@/locales";\nsetLocale("ko");`,
  "web/src/plain.spec.ts": `import i18n from "@/locales";`,
  "web/src/catalog.ts": `export const all = import.meta.glob("./catalog/*.json");`,
  "web/src/catalog/one.json": "{}",
  "web/src/catalog.spec.ts": `import { all } from "./catalog";`,
  "web/src/test/readData.ts": `import fs from "node:fs";\nexport const d = () => fs.readFileSync("src/data/a.json");`,
  "web/src/data/a.json": `{"value":1}`,
  "web/src/data.spec.ts": `import { d } from "./test/readData";`,
  "web/src/utils/q.ts": `export const q = 1;\nconst cfg = "../../../src/config/setup.json";`,
  "src/config/setup.json": "{}",
  "src/config/state.json": "{}",
  "src/config/tpl.json": "{}",
  "web/src/utils/tpl.spec.ts": "const t = await import(`../../../src/config/tpl.json`);",
  "web/src/utils/state.ts": `export const st = "../../../src/config/state.json";`,
  "web/src/utils/state.spec.ts": `import { st } from "./state";`,
  "web/src/test/helper.ts": "export const h = 1;",
  "web/src/utils/a.ts": "export const a = 1;",
  "web/src/comp/B.vue": `<script setup>import { a } from "@/utils/a";</script>`,
  "web/src/comp/B.spec.ts": `import B from "./B.vue";`,
  "web/src/utils/c.ts": "export const c = 1;",
  "web/src/utils/c.spec.ts": `import { c } from "./c";\nimport { h } from "../test/helper";`,
  "web/src/locales/languages/en-US.json": JSON.stringify(EN),
  "web/src/locales/languages/de-DE.json": JSON.stringify({ x: { hello: "Hallo Welt" } }),
  "web/src/locales/keys.spec.ts": `import fs from "node:fs";\nfs.readFileSync("en-US.json");`,
  "web/src/comp/Attr.vue": [
    `<template><b :title="t('y.attr')">{{ $t("y.dollar") }}</b></template>`,
    "<script setup>const a = i18n.global.t('y.glob'); const b = t(`y.tpl`);</script>",
  ].join("\n"),
  "web/src/comp/Attr.spec.ts": `import A from "./Attr.vue";`,
  "web/src/comp/Hi.vue": `<template>{{ t("x.hello") }}</template>`,
  "web/src/comp/Hi.spec.ts": `import Hi from "./Hi.vue";`,
  "web/src/comp/New.vue": `<template>{{ t("z.added") }}</template>`,
  "web/src/comp/New.spec.ts": `import N from "./New.vue";`,
  "web/src/one.ts": `export const one = import.meta.glob("./one/?.json");`,
  "web/src/one/a.json": "{}",
  "web/src/one.spec.ts": `import { one } from "./one";`,
  "src/config/parity.json": "{}",
  "web/src/utils/parity.spec.ts": `import p from "../../../src/config/parity.json";`,
  "src/config/raw.json": "1",
  "web/src/utils/raw.spec.ts": `import r from "../../../src/config/raw.json?inline";`,
  "web/index.html": "<html></html>",
});
const base = commit();

const run = (files) => {
  git("checkout", "-q", base);
  write(files);
  return select({ repo, base, head: commit() });
};

test("a changed spec selects itself", () => {
  assert.deepEqual(graphSpecs(run({ "web/src/utils/c.spec.ts": "// edit" })), [
    "src/utils/c.spec.ts",
  ]);
});

test("a code file selects specs through alias and relative imports", () => {
  assert.deepEqual(graphSpecs(run({ "web/src/utils/a.ts": "export const a = 2;" })), [
    "src/comp/B.spec.ts",
  ]);
});

test("a non-setup test helper is a normal graph node", () => {
  assert.deepEqual(graphSpecs(run({ "web/src/test/helper.ts": "export const h = 2;" })), [
    "src/utils/c.spec.ts",
  ]);
});

test("config and setup files run everything", () => {
  assert.equal(run({ "web/package.json": `{"a":1}` }).mode, "full");
  assert.equal(run({ "web/src/test/setup.ts": "//" }).mode, "full");
});

test("app code loaded by the setup file runs everything", () => {
  const r = run({ "web/src/utils/q.ts": "export const q = 2;" });
  assert.equal(r.mode, "full");
  assert.match(r.reason, /^loaded by setupTests for every spec: web\/src\/utils\/q\.ts$/);
  assert.equal(r.setupHits, 1);
});

test("a changed file outside web/ picks the spec that imports it", () => {
  const r = run({ "src/config/parity.json": `{"a":1}`, "web/.prettierignore": "x" });
  assert.equal(r.mode, "picked");
  assert.deepEqual(graphSpecs(r), ["src/utils/parity.spec.ts"]);
});

test("a changed code file outside web/ runs everything, since it can re-export other files", () => {
  git("checkout", "-q", base);
  write({
    "src/config/shared.ts": "export const s = 1;",
    "web/src/utils/shared.spec.ts": `import { s } from "../../../src/config/shared";`,
  });
  const b2 = commit();
  write({ "src/config/shared.ts": "export const s = 2;", "web/.prettierignore": "x" });
  const r = select({ repo, base: b2, head: commit() });
  assert.equal(r.reason, "src/utils/shared.spec.ts imports code outside web/: src/config/shared.ts");
});

test("a glob over files outside web/ runs everything when an outside file changes", () => {
  git("checkout", "-q", base);
  write({ "web/src/utils/cat.spec.ts": `const all = import.meta.glob("../../../src/config/*.json");` });
  const b2 = commit();
  write({ "src/config/parity.json": `{"b":1}`, "web/.prettierignore": "y" });
  const r = select({ repo, base: b2, head: commit() });
  assert.equal(r.reason, `src/utils/cat.spec.ts globs files outside web/: ../../../src/config/*.json`);
});

test("globs with ? or [...] over files outside web/ run everything", () => {
  for (const pat of ["?.json", "?arity.json", "[ab].json"]) {
    git("checkout", "-q", base);
    write({ "web/src/utils/cat.spec.ts": `const all = import.meta.glob("../../../src/config/${pat}");` });
    const b2 = commit();
    write({ "src/config/parity.json": `{"c":1}`, "web/.prettierignore": pat });
    assert.equal(select({ repo, base: b2, head: commit() }).mode, "full", pat);
  }
});

test("a glob-like string that no repo file can match does not run everything", () => {
  git("checkout", "-q", base);
  write({ "web/src/utils/url.spec.ts": `const hostile = "../../../config/logout?";` });
  const b2 = commit();
  write({ "src/config/parity.json": `{"e":1}`, "web/.prettierignore": "u" });
  const r = select({ repo, base: b2, head: commit() });
  assert.equal(r.mode, "picked", r.reason);
  assert.deepEqual(graphSpecs(r), ["src/utils/parity.spec.ts"]);
});

test("a glob whose only outside match was deleted runs everything", () => {
  git("checkout", "-q", base);
  write({
    "src/gone/a.json": "{}",
    "web/src/utils/gone.spec.ts": `const all = import.meta.glob("../../../src/gone/*.json");`,
  });
  const b2 = commit();
  write({ "src/gone/a.json": null, "web/.prettierignore": "g" });
  assert.equal(select({ repo, base: b2, head: commit() }).mode, "full");
});

test("outside JSON re-exported by unchanged outside code runs everything", () => {
  git("checkout", "-q", base);
  write({
    "src/config/bridge.ts": `export { default } from "./parity.json";`,
    "web/src/utils/bridge.spec.ts": `import b from "../../../src/config/bridge";`,
  });
  const b2 = commit();
  write({ "src/config/parity.json": `{"d":1}`, "web/.prettierignore": "z" });
  const r = select({ repo, base: b2, head: commit() });
  assert.equal(r.reason, "src/utils/bridge.spec.ts imports code outside web/: src/config/bridge.ts");
});

test("a chain through outside code back into web/ runs everything", () => {
  git("checkout", "-q", base);
  write({
    "src/config/bridge2.ts": `export * from "../../web/src/utils/data2";`,
    "web/src/utils/data2.ts": `export const d = "../../../src/config/parity.json";`,
    "web/src/utils/bridge2.spec.ts": `import "../../../src/config/bridge2";`,
  });
  const b2 = commit();
  write({ "src/config/parity.json": `{"e":1}`, "web/.prettierignore": "w" });
  assert.equal(select({ repo, base: b2, head: commit() }).mode, "full");
});

test("a template-literal import of a changed file outside web/ picks its importer", () => {
  const r = run({ "src/config/tpl.json": `{"a":1}`, "web/.prettierignore": "x" });
  assert.deepEqual(graphSpecs(r), ["src/utils/tpl.spec.ts"]);
});

test("a changed file outside web/ picks the specs that reach the web file naming it", () => {
  const r = run({ "src/config/state.json": `{"a":1}`, "web/.prettierignore": "x" });
  assert.deepEqual(graphSpecs(r), ["src/utils/state.spec.ts"]);
});

test("a changed file outside web/ named by a setup-loaded file runs everything", () => {
  const r = run({ "src/config/setup.json": `{"a":1}`, "web/.prettierignore": "x" });
  assert.equal(r.mode, "full");
  assert.equal(r.reason, "setupTests loads src/utils/q.ts, which names src/config/setup.json");
});

test("index.html runs everything, since a spec reads it from disk", () => {
  assert.equal(run({ "web/index.html": "<html>2</html>" }).mode, "full");
  assert.equal(run({ "web/index.html": null }).mode, "full");
});

test("a query-suffixed import of a changed file outside web/ picks its importer", () => {
  const r = run({ "src/config/raw.json": "2", "web/.prettierignore": "x" });
  assert.deepEqual(graphSpecs(r), ["src/utils/raw.spec.ts"]);
});

test("a change outside web/ runs the specs that read files from disk", () => {
  const r = run({ "src/other/x.rs": "//", "web/.prettierignore": "x" });
  assert.ok(r.specs.includes(FS_HELPER_SPEC));
});

test("the shard durations file runs everything", () => {
  assert.equal(run({ "web/scripts/ui-shard-durations.json": "{" }).mode, "full");
});

test("an added locale key selects only the specs that read locale files", () => {
  const r = run({
    "web/src/locales/languages/en-US.json": JSON.stringify({ ...EN, z: { new: "New" } }),
  });
  assert.equal(r.mode, "picked");
  assert.ok(r.specs.includes(FS_SPEC));
  assert.deepEqual(graphSpecs(r), []);
});

test("an added locale key selects the specs of components that already use it", () => {
  const r = run({
    "web/src/locales/languages/en-US.json": JSON.stringify({ ...EN, z: { added: "Added" } }),
  });
  assert.deepEqual(graphSpecs(r), ["src/comp/New.spec.ts"]);
});

test("a bulk change of over 200 locale values runs everything", () => {
  const z = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`k${i}`, `value ${i}`]));
  const r = run({ "web/src/locales/languages/en-US.json": JSON.stringify({ ...EN, z }) });
  assert.equal(r.mode, "full");
});

test("a question mark in an import.meta.glob pattern is a wildcard", () => {
  assert.deepEqual(graphSpecs(run({ "web/src/one/a.json": `{"a":1}` })), ["src/one.spec.ts"]);
});

test("a non-English locale change selects the specs that read locale files", () => {
  const r = run({ "web/src/locales/languages/de-DE.json": JSON.stringify({ x: { hello: "Hi" } }) });
  assert.ok(r.specs.includes(FS_SPEC));
  assert.deepEqual(graphSpecs(r), []);
});

test("a non-English locale change follows its loader to specs using the app locale code", () => {
  const r = run({ "web/src/locales/languages/security/ko-KR.json": JSON.stringify({ siem: {} }) });
  assert.equal(r.mode, "picked");
  assert.deepEqual(graphSpecs(r), ["src/router.spec.ts"]);
});

test("deleting a file matched by import.meta.glob selects the glob's consumers", () => {
  assert.deepEqual(graphSpecs(run({ "web/src/catalog/one.json": null })), ["src/catalog.spec.ts"]);
});

test("specs importing a helper that reads files run for any web/src change", () => {
  assert.ok(run({ "web/src/data/a.json": `{"value":2}` }).specs.includes(FS_HELPER_SPEC));
});

test("specs that read source through fs run for any web/src change", () => {
  assert.ok(run({ "web/src/utils/a.ts": "export const a = 3;" }).specs.includes(FS_SPEC));
  assert.ok(run({ "web/src/utils/orphan.ts": "export {};" }).specs.includes(FS_SPEC));
});

test("keys used in vue attributes, $t, i18n.global.t and template literals are found", () => {
  for (const k of Object.keys(EN.y)) {
    const r = run({
      "web/src/locales/languages/en-US.json": JSON.stringify({
        ...EN,
        y: { ...EN.y, [k]: "Changed" },
      }),
    });
    assert.deepEqual(graphSpecs(r), ["src/comp/Attr.spec.ts"], k);
  }
});

test("a changed locale value selects the specs of the files using the key", () => {
  const r = run({
    "web/src/locales/languages/en-US.json": JSON.stringify({
      ...EN,
      x: { ...EN.x, hello: "Hi there" },
    }),
  });
  assert.deepEqual(graphSpecs(r), ["src/comp/Hi.spec.ts"]);
});

test("no web/ change skips the UI suite", () => {
  assert.equal(run({ "README.md": "y" }).mode, "skip");
});

test("the gate counts statement lines only and treats a file without coverage as uncovered", () => {
  const diff = [
    "+++ b/web/src/a.ts",
    "@@ -1,0 +1,3 @@",
    "+covered();",
    "+// comment",
    "+missed();",
    "+++ b/web/src/b.ts",
    "@@ -4,0 +5,2 @@",
    "+x();",
    "+",
  ].join("\n");
  assert.deepEqual([...parseDiff(diff).get("src/a.ts")], [1, 2, 3]);
  const st = (line) => ({ start: { line }, end: { line } });
  const coverage = {
    "/w/web/src/a.ts": { statementMap: { 0: st(1), 1: st(3) }, s: { 0: 4, 1: 0 } },
  };
  const r = gate({
    diff,
    coverage,
    inScope: () => true,
    readSource: (f) =>
      f === "src/a.ts" ? "covered();\n// comment\nmissed();\n" : "\n\n\n\nx();\n",
    min: 70,
  });
  assert.equal(r.exec, 3);
  assert.equal(r.covered, 1);
  assert.equal(r.pass, false);
  assert.equal(
    gate({ diff: "", coverage, inScope: () => true, readSource: () => "", min: 70 }).pass,
    true,
  );
});
test("the gate counts changed lines inside a multiline statement that never ran", () => {
  const diff = ["+++ b/web/src/m.ts", "@@ -3 +3 @@", "+  b,"].join("\n");
  const span = (a, b) => ({ start: { line: a }, end: { line: b } });
  const gateWith = (statementMap, s) =>
    gate({
      diff,
      coverage: { "/w/web/src/m.ts": { statementMap, s } },
      inScope: () => true,
      readSource: () => "f();\nreturn Math.max(\n  b,\n  c,\n);\n",
      min: 70,
    });
  const r = gateWith({ 0: span(2, 5) }, { 0: 0 });
  assert.deepEqual([r.exec, r.pass], [1, false]);
  // Stricter rule: an inner statement that never ran leaves the line uncovered even if the outer one ran.
  assert.equal(gateWith({ 0: span(1, 6), 1: span(3, 3) }, { 0: 1, 1: 0 }).covered, 0);
  assert.equal(gateWith({ 0: span(1, 6), 1: span(2, 5) }, { 0: 1, 1: 2 }).covered, 1);
});
process.on("exit", () => fs.rmSync(repo, { recursive: true, force: true }));
