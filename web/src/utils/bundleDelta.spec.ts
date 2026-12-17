// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { describe, expect, it } from "vitest";

import {
  annotation,
  buildReport,
  buildLazy,
  diffLazy,
  diffReports,
  EXTERNAL_CONTENT_DIR,
  findDoors,
  groupOf,
  LABEL_ALLOWANCE_BYTES,
  LAZY_CHUNK_WARN_BYTES,
  LAZY_MAX_GROWTH_BYTES,
  LAZY_OVERRIDE_LABEL,
  MAX_GROWTH_BYTES,
  OVERRIDE_LABEL,
  renderLazyMarkdown,
  renderMarkdown,
  type EntryReport,
  withScriptAssets,
} from "./bundleDelta";

type Mods = Record<string, { b: number; p?: string[]; v?: string[]; c?: string }>;

const report = (modules: Mods, over: Partial<EntryReport> = {}): EntryReport => {
  const full = Object.fromEntries(
    Object.entries(modules).map(([id, m]) => [
      id,
      { b: m.b, d: m.p ?? [], v: m.v ?? [], c: m.c ?? "index" },
    ]),
  );
  return {
    version: 1,
    dsContentSha: "aaaaaaaa",
    total: 1_000_000,
    js: 900_000,
    css: 100_000,
    assets: {},
    modules: full,
    ...over,
  };
};

const base = report({ "src/main.ts": { b: 1000 }, "src/App.vue": { b: 2000, p: ["src/main.ts"] } });
const grown = (bytes: number, extra: Mods = {}) =>
  report({ ...base.modules, ...extra }, { total: base.total + bytes, js: base.js + bytes });

describe("buildReport", () => {
  it("sums only the assets index.html loads and merges a module's parts", () => {
    const raw = {
      dsContentSha: "abc",
      chunks: {
        "assets/index-AbCd1234.js": {
          externalGz: 40,
          modules: { "src/a.ts": [10, ["src/main.ts"], ["src/App.vue"]], "src/b.ts": [5, [], []] },
        },
        "assets/vendor/o2cs-luxon.AbCd1234.js": {
          externalGz: 2,
          modules: { "node_modules/luxon/x.js": [7, [], []] },
        },
        "assets/lazy-AbCd1234.js": { externalGz: 999, modules: { "src/lazy.ts": [99, [], []] } },
      },
    };
    const out = buildReport(raw, {
      "assets/index-AbCd1234.js": 300,
      "assets/vendor/o2cs-luxon.AbCd1234.js": 100,
      "assets/index-ZyXw9876.css": 50,
    });
    expect(out).toMatchObject({
      total: 450,
      js: 400,
      css: 50,
      externalGz: 42,
      dsContentSha: "abc",
    });
    expect(Object.keys(out.modules)).toEqual(["src/a.ts", "src/b.ts", "node_modules/luxon/x.js"]);
    expect(out.modules["node_modules/luxon/x.js"].c).toBe("o2cs-luxon");
    expect(out.modules["src/a.ts"]).toEqual({
      b: 10,
      d: ["src/main.ts"],
      v: ["src/App.vue"],
      c: "index",
    });
  });
});

describe("diffReports: the growth limit", () => {
  it.each([
    ["unchanged", 0, "pass"],
    ["shrinks", -5000, "pass"],
    ["grows within the limit", 1500, "pass"],
    ["grows by exactly the limit", MAX_GROWTH_BYTES, "pass"],
    ["grows past the limit", MAX_GROWTH_BYTES + 1, "fail"],
  ])("%s", (_name, bytes, status) => {
    const v = diffReports(base, grown(bytes), []);
    expect(v.status).toBe(status);
    expect(v.own).toBe(bytes);
  });

  it("charges only this PR: the base is whatever the PR was merged onto, not a constant", () => {
    const later = report(base.modules, { total: 1_400_000, js: 1_300_000 });
    expect(
      diffReports(later, report(base.modules, { total: 1_400_500, js: 1_300_500 }), []).status,
    ).toBe("pass");
  });
});

describe("diffReports: the override label", () => {
  const bytes = 30_000;

  it("raises the allowance by a fixed amount and says so", () => {
    const v = diffReports(base, grown(bytes), [OVERRIDE_LABEL]);
    expect(v).toMatchObject({
      status: "pass",
      limit: MAX_GROWTH_BYTES + LABEL_ALLOWANCE_BYTES,
      overrideApplied: true,
    });
    expect(renderMarkdown(v)).toContain(
      `includes the ${LABEL_ALLOWANCE_BYTES.toLocaleString("en-US")} B \`${OVERRIDE_LABEL}\` allowance`,
    );
  });

  it("is not a blank cheque: growth past the raised allowance still fails", () => {
    expect(
      diffReports(base, grown(MAX_GROWTH_BYTES + LABEL_ALLOWANCE_BYTES + 1), [OVERRIDE_LABEL])
        .status,
    ).toBe("fail");
  });

  it("ignores other labels and near-miss names", () => {
    expect(
      diffReports(base, grown(bytes), ["ready-for-ci", "entry-size-okay", "Entry-Size-OK"]).status,
    ).toBe("fail");
  });
});

describe("diffReports: AI data-source content from the other repository", () => {
  const withContent = (externalGz: number, over: Partial<EntryReport>) =>
    report(base.modules, { externalGz, ...over });

  it("shows but does not charge content bytes when the content commit moved", () => {
    const b = withContent(10_000, {});
    const h = withContent(30_000, { total: 1_020_000, js: 920_000, dsContentSha: "bbbbbbbb" });
    const v = diffReports(b, h, []);
    expect(v).toMatchObject({ delta: 20_000, external: 20_000, own: 0, status: "pass" });
    expect(renderMarkdown(v)).toContain("not charged to this PR");
  });

  it("charges everything when the content commit is the same", () => {
    const h = withContent(30_000, { total: 1_020_000, js: 920_000 });
    expect(diffReports(withContent(10_000, {}), h, [])).toMatchObject({
      external: 0,
      status: "fail",
    });
  });

  it("still charges code growth when the content moved too", () => {
    const b = withContent(10_000, {});
    const h = report(
      { ...b.modules, "src/new.ts": { b: 9000, p: ["src/main.ts"] } },
      { externalGz: 10_000, total: 1_009_000, js: 909_000, dsContentSha: "bbbbbbbb" },
    );
    expect(diffReports(b, h, [])).toMatchObject({ external: 0, own: 9000, status: "fail" });
  });

  it("charges everything when a content commit is unknown", () => {
    const b = withContent(10_000, { dsContentSha: "" });
    const h = withContent(30_000, { total: 1_020_000, js: 920_000, dsContentSha: "bbbbbbbb" });
    expect(diffReports(b, h, []).external).toBe(0);
  });
});

describe("diffReports: no base report", () => {
  it("does not fail, and says nothing was compared", () => {
    const v = diffReports(null, grown(500_000), []);
    expect(v.status).toBe("no-base");
    expect(renderMarkdown(v)).toContain("not compared");
    expect(annotation(v)).toContain("not checked");
  });
});

describe("findDoors", () => {
  const head = report(
    {
      ...base.modules,
      "src/router.ts": { b: 300, p: ["src/main.ts"] },
      "src/views/Page.vue": { b: 5000, p: ["src/router.ts"] },
      "src/views/Child.vue": { b: 3000, p: ["src/views/Page.vue"] },
      "node_modules/monaco-editor/esm/a.js": {
        b: 70_000,
        p: ["src/views/Child.vue"],
        c: "monaco-editor",
      },
      "node_modules/monaco-editor/esm/b.js": { b: 50_000, p: [], c: "monaco-editor" },
      "node_modules/other/z.js": { b: 4000, p: [], c: "other" },
    },
    { total: 1_100_000 },
  );

  it("charges everything that came in behind one edge to that edge, and names it", () => {
    const { doors } = findDoors(base, head);
    expect(doors[0]).toMatchObject({ from: ["src/main.ts"], to: "src/router.ts", modules: 5 });
    expect(doors[0].bytes).toBe(300 + 5000 + 3000 + 70_000 + 50_000);
  });

  it("reports a module that rides in a new chunk with no importer of its own on its own row", () => {
    const { doors } = findDoors(base, head);
    expect(doors.find((d) => d.to === "chunk other")).toMatchObject({ bytes: 4000, modules: 1 });
  });

  it("does not call a module a door when only a barrel shows an old importer and a new module also imports it", () => {
    const viaBarrel = report({
      ...base.modules,
      "src/Page.vue": { b: 500, p: ["src/main.ts"] },
      "node_modules/ui/Picker.js": { b: 900, p: ["src/Page.vue"], v: ["src/App.vue"] },
    });
    const { doors } = findDoors(base, viaBarrel);
    expect(doors).toHaveLength(1);
    expect(doors[0]).toMatchObject({
      from: ["src/main.ts"],
      to: "src/Page.vue",
      bytes: 1400,
      modules: 2,
    });
  });

  it("keeps a direct import from an old module as its own door, so a lazy page alone would not remove the bytes", () => {
    const direct = report({
      ...base.modules,
      "src/Page.vue": { b: 500, p: ["src/main.ts"] },
      "node_modules/ui/Picker.js": { b: 900, p: ["src/App.vue", "src/Page.vue"] },
    });
    const { doors } = findDoors(base, direct);
    expect(doors.map((d) => [d.from, d.to, d.bytes])).toEqual([
      [["src/App.vue"], "node_modules/ui/Picker.js", 900],
      [["src/main.ts"], "src/Page.vue", 500],
    ]);
  });

  it("opens a door for new modules that import each other in a cycle", () => {
    const cycle = report({
      ...base.modules,
      "src/A.vue": { b: 5000, p: ["src/main.ts", "src/B.vue"] },
      "src/B.vue": { b: 3000, p: ["src/A.vue"] },
      "src/x.ts": { b: 100, p: ["src/main.ts"] },
    });
    const { doors } = findDoors(base, cycle);
    expect(doors[0]).toMatchObject({
      from: ["src/main.ts"],
      to: "src/A.vue",
      bytes: 8000,
      modules: 2,
    });
    expect(doors[1]).toMatchObject({ to: "src/x.ts", bytes: 100 });
  });

  it("lists every old module that imports the new one, alphabetically", () => {
    const two = report({
      ...base.modules,
      "src/x.ts": { b: 400, p: ["src/main.ts", "src/App.vue"] },
    });
    expect(findDoors(base, two).doors).toHaveLength(1);
    expect(findDoors(base, two).doors[0].from).toEqual(["src/App.vue", "src/main.ts"]);
  });
});

describe("renderMarkdown", () => {
  const regress = report(
    {
      ...base.modules,
      "src/router.ts": { b: 300, p: ["src/main.ts"] },
      "node_modules/monaco-editor/esm/a.js": { b: 70_000, p: ["src/router.ts"] },
      "locale:alerts": { b: 900, p: [] },
    },
    { total: base.total + 60_000, js: base.js + 50_000, css: base.css + 10_000 },
  );

  it("names the edge to make lazy and tells the author how to override", () => {
    const text = renderMarkdown(diffReports(base, regress, []));
    expect(text).toContain("❌ over the growth limit");
    expect(text).toContain("| `src/main.ts` | `src/router.ts` |");
    expect(text).toContain("Start with `src/main.ts` → `src/router.ts`");
    expect(text).toContain("add the `entry-size-ok` label");
    expect(text).toContain("re-run the failed job");
    expect(text).toContain("| monaco-editor |");
    expect(text).toContain("| alerts | +900 |");
    expect(text).toContain("| CSS | 100,000 | 110,000 | +10,000 |");
  });

  it("puts the same advice in the annotation on one line", () => {
    const note = annotation(diffReports(base, regress, []));
    expect(note).not.toContain("\n");
    expect(note).toContain("Entry grew +60,000 B");
    expect(note).toContain("entry-size-ok");
  });

  it("does not let a file name break the table or start a workflow command", () => {
    const evil = "src/a`|b\n::add-mask::x.ts";
    const head = report(
      { ...base.modules, [evil]: { b: 60_000, p: ["src/main.ts"] } },
      { total: base.total + 60_000 },
    );
    const v = diffReports(base, head, []);
    expect(renderMarkdown(v)).not.toMatch(/\n::/);
    expect(annotation(v)).not.toMatch(/[\n`|]b/);
    expect(renderMarkdown(v)).toContain("`src/a??b?::add-mask::x.ts`");
  });

  it("lists only modules that grew, not the ones that left", () => {
    const smaller = report({ "src/main.ts": { b: 1000 } }, { total: base.total - 2000 });
    const text = renderMarkdown(diffReports(base, smaller, []));
    expect(text).not.toContain("Largest new or grown modules");
    expect(text).toContain("| src/App.vue | -2,000 |");
  });

  it("stays short on a pass with nothing new", () => {
    const text = renderMarkdown(diffReports(base, grown(0), []));
    expect(text).toContain("✅ within the growth limit");
    expect(text).not.toContain("New imports");
  });
});

describe("groupOf", () => {
  it.each([
    ["node_modules/@scope/pkg/dist/a.js", "@scope/pkg"],
    ["node_modules/lodash-es/a.js", "lodash-es"],
    ["src/components/dashboards/Panel.vue", "src/components/dashboards"],
    ["src/App.vue", "src/App.vue"],
    ["src/stores/user.ts", "src/stores"],
    ["locale:alerts", "locale (en-US)"],
    [`${EXTERNAL_CONTENT_DIR}generated/x.md`, "AI data-source content (external repo)"],
  ])("%s -> %s", (id, group) => {
    expect(groupOf(id)).toBe(group);
  });
});

describe("lazy chunks", () => {
  const lazy = (chunks: Record<string, number>) =>
    buildLazy(
      Object.fromEntries(Object.keys(chunks).map((k) => [`assets/${k}.hash.js`, k])),
      Object.fromEntries(Object.entries(chunks).map(([k, b]) => [`assets/${k}.hash.js`, b])),
    );
  const withLazy = (chunks: Record<string, number>) => report(base.modules, { lazy: lazy(chunks) });
  const lazyBase = withLazy({
    "src/views/Dashboards.vue": 200_000,
    "chunk:echarts": 300_000,
    "src/locales/languages/ru-RU.json": 40_000,
  });

  it("buildLazy keys by stable key, merges a chunk's JS and CSS and keeps locales apart", () => {
    const out = buildLazy(
      {
        "assets/Dashboards.AbC12x.js": "src/views/Dashboards.vue",
        "assets/Dashboards.ZzZ99y.css": "src/views/Dashboards.vue [css]",
        "assets/ru-RU.Q1w2E3.js": "src/locales/languages/ru-RU.json",
      },
      {
        "assets/Dashboards.AbC12x.js": 100,
        "assets/Dashboards.ZzZ99y.css": 20,
        "assets/ru-RU.Q1w2E3.js": 7,
        "monacoeditorwork/editor.worker.bundle.js": 999,
      },
    );
    expect(out).toEqual({
      total: 120,
      localeTotal: 7,
      chunks: {
        "src/views/Dashboards.vue": 100,
        "src/views/Dashboards.vue [css]": 20,
        "src/locales/languages/ru-RU.json": 7,
      },
    });
  });

  it("buildReport adds lazy data only when the plugin listed lazy files", () => {
    const raw = { dsContentSha: "", chunks: {} };
    expect(buildReport(raw, {}).lazy).toBeUndefined();
    expect(
      buildReport({ ...raw, lazy: { "a.js": "src/a.vue" } }, {}, { "a.js": 5 }).lazy?.total,
    ).toBe(5);
  });

  it("passes identical builds", () => {
    expect(diffLazy(lazyBase, lazyBase, [])).toMatchObject({ status: "pass", delta: 0, rows: [] });
  });

  it("fails only when the net total grows past the limit", () => {
    const at = withLazy({
      ...lazyBase.lazy!.chunks,
      "chunk:echarts": 300_000 + LAZY_MAX_GROWTH_BYTES,
    });
    const over = withLazy({
      ...lazyBase.lazy!.chunks,
      "chunk:echarts": 300_001 + LAZY_MAX_GROWTH_BYTES,
    });
    expect(diffLazy(lazyBase, at, []).status).toBe("pass");
    const v = diffLazy(lazyBase, over, []);
    expect(v.status).toBe("fail");
    expect(renderLazyMarkdown(v)).toContain("❌ over the growth limit");
    expect(renderLazyMarkdown(v)).toContain(`add the \`${LAZY_OVERRIDE_LABEL}\` label`);
  });

  it("lets the lazy label skip the lazy failure", () => {
    const over = withLazy({ ...lazyBase.lazy!.chunks, "src/views/Heavy.vue": 300_000 });
    const v = diffLazy(lazyBase, over, [LAZY_OVERRIDE_LABEL]);
    expect(v).toMatchObject({ status: "pass", overrideApplied: true });
    expect(renderLazyMarkdown(v)).toContain("label is set");
  });

  it("keeps the two labels apart: neither one loosens the other check", () => {
    const both = report(base.modules, {
      total: base.total + MAX_GROWTH_BYTES + 1,
      lazy: lazy({ ...lazyBase.lazy!.chunks, "src/views/Heavy.vue": 300_000 }),
    });
    const statuses = (labels: string[]) => {
      const v = diffReports(lazyBase, both, labels);
      return [v.status, v.lazy.status];
    };
    expect(statuses([OVERRIDE_LABEL])).toEqual(["pass", "fail"]);
    expect(statuses([LAZY_OVERRIDE_LABEL])).toEqual(["fail", "pass"]);
  });

  it("counts script assets (`?url` libraries, web workers) under a name without the hash", () => {
    const keys = withScriptAssets({ "assets/A.AbC12xyz.js": "src/A.vue" }, [
      "assets/A.AbC12xyz.js",
      "assets/echarts.min-DHt4Zf1a.js",
      "assets/markdown.worker-DoIHUQjO.mjs",
      "assets/logo.AbC12xyz.svg",
      "assets/vendor",
    ]);
    expect(keys).toEqual({
      "assets/A.AbC12xyz.js": "src/A.vue",
      "assets/echarts.min-DHt4Zf1a.js": "asset:echarts.min",
      "assets/markdown.worker-DoIHUQjO.mjs": "asset:markdown.worker",
    });
  });

  it("does not fail a renamed or split chunk with the same total", () => {
    const split = withLazy({
      "src/views/Dashboards.vue": 120_000,
      "src/views/DashboardPanel.vue": 80_000,
      "chunk:echarts2": 300_000,
      "src/locales/languages/ru-RU.json": 40_000,
    });
    const v = diffLazy(lazyBase, split, []);
    expect(v).toMatchObject({ status: "pass", delta: 0, warnings: [] });
    expect(v.rows.map((r) => [r.key, r.kind])).toEqual([
      ["chunk:echarts", "removed"],
      ["chunk:echarts2", "new"],
      ["src/views/Dashboards.vue", "shrank"],
      ["src/views/DashboardPanel.vue", "new"],
    ]);
  });

  it("warns but does not fail when an existing chunk grows past the per-chunk mark", () => {
    const h = withLazy({ ...lazyBase.lazy!.chunks, "src/views/Dashboards.vue": 260_000 });
    const v = diffLazy(lazyBase, h, []);
    expect(v.status).toBe("pass");
    expect(v.warnings.map((w) => [w.key, w.kind])).toEqual([["src/views/Dashboards.vue", "grew"]]);
  });

  it("does not warn on a new chunk, however large", () => {
    const h = withLazy({
      ...lazyBase.lazy!.chunks,
      "src/views/New.vue": LAZY_CHUNK_WARN_BYTES + 1,
    });
    expect(diffLazy(lazyBase, h, []).warnings).toEqual([]);
  });

  it("does not fail code moved from the entry into lazy chunks, and says why", () => {
    const h = report(base.modules, {
      total: base.total - 150_000,
      lazy: lazy({ ...lazyBase.lazy!.chunks, "chunk:echarts": 450_000 }),
    });
    const v = diffLazy(lazyBase, h, []);
    expect(v).toMatchObject({ status: "pass", delta: 150_000, entryOffset: -150_000, charged: 0 });
    expect(renderLazyMarkdown(v)).toContain("The entry shrank 150,000 B");
  });

  it("checks the en-US source strings as app code, not as translations", () => {
    const h = withLazy({
      ...lazyBase.lazy!.chunks,
      "src/locales/languages/en-US.json?block=alerts": LAZY_MAX_GROWTH_BYTES + 1,
      "src/locales/languages/security/ru-RU.json": 500_000,
    });
    const v = diffLazy(lazyBase, h, []);
    expect(v).toMatchObject({ status: "fail", delta: LAZY_MAX_GROWTH_BYTES + 1 });
    expect(v.head!.localeTotal).toBe(540_000);
  });

  it("never fails or warns on locale chunks", () => {
    const h = withLazy({ ...lazyBase.lazy!.chunks, "src/locales/languages/ru-RU.json": 500_000 });
    const v = diffLazy(lazyBase, h, []);
    expect(v).toMatchObject({ status: "pass", delta: 0, warnings: [] });
    expect(renderLazyMarkdown(v)).toContain(
      "| translation chunks (not checked) | 40,000 | 500,000 | +460,000 |",
    );
  });

  it("handles an empty lazy set on either side", () => {
    const empty = withLazy({});
    expect(diffLazy(empty, empty, [])).toMatchObject({ status: "pass", delta: 0 });
    expect(diffLazy(lazyBase, empty, [])).toMatchObject({ status: "pass", delta: -500_000 });
    expect(diffLazy(empty, lazyBase, []).status).toBe("fail");
  });

  it.each([
    ["the base report has no lazy data", () => base, () => lazyBase, "base report has no lazy"],
    ["the head report has no lazy data", () => lazyBase, () => base, "build's report has no lazy"],
    ["there is no base report", () => null, () => lazyBase, "No base report"],
  ])("skips with a note when %s, and leaves the entry check alone", (_n, b, h, note) => {
    const v = diffReports(b(), h(), []);
    expect(v.lazy.status).toBe("skipped");
    expect(renderLazyMarkdown(v.lazy)).toContain("⚠️ not compared");
    expect(renderLazyMarkdown(v.lazy)).toContain(note);
    expect(v.status).toBe(b() ? "pass" : "no-base");
  });
});
