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

// The build keeps only the first screen's en-US keys in the entry and loads every other key in a
// section chunk that the modules naming it import (scripts/localeSplitPlugin.ts). A key that is in
// neither shows as its raw path, e.g. "alerts.header", so these scans walk the real source tree.
import { describe, it, expect, vi } from "vitest";
import { globSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  computeLocaleSplit,
  eagerSourceFiles,
  linkTargets,
  localeSplitPlugin,
} from "../../scripts/localeSplitPlugin";

type Messages = Record<string, unknown>;

const SRC = resolve(__dirname, "..");
const en = JSON.parse(readFileSync(join(SRC, "locales/languages/en-US.json"), "utf8")) as Messages;
const split = computeLocaleSplit(SRC, en);

const leaves: string[] = [];
const walk = (node: Messages, prefix: string) => {
  for (const [key, value] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) walk(value as Messages, path);
    else leaves.push(path);
  }
};
walk(en, "");

const has = (messages: Messages, path: string) =>
  path
    .split(".")
    .reduce<unknown>((node, part) => (node as Messages | undefined)?.[part], messages) !==
  undefined;

// Every literal that starts like a key ("alerts.header", "dbm.", `onboarding.${id}`) names the keys it prefixes.
const KEY_LITERAL = new RegExp(`["'\`]((?:${Object.keys(en).join("|")})\\.[A-Za-z0-9_.-]*)`, "g");
const leavesBySection = Map.groupBy(leaves, (key) => key.split(".")[0]);
const namedKeys = (source: string) => {
  const out = new Set<string>();
  for (const m of source.matchAll(KEY_LITERAL))
    for (const key of leavesBySection.get(m[1].split(".")[0]) ?? [])
      if (key.startsWith(m[1])) out.add(key);
  return out;
};

const isTest = (f: string) =>
  /\.(spec|test)\.[jt]sx?$/.test(f) || /\/(__mocks__|__tests__|test)\//.test(f);
const sourceFiles = globSync("**/*.{ts,tsx,js,jsx,vue,json}", { cwd: SRC })
  .map((f) => join(SRC, f))
  .filter((f) => !isTest(f) && !f.includes("/locales/languages/"));

describe("en-US text split at build time", () => {
  it("keeps every key the first screen names in the entry text", () => {
    const eager = eagerSourceFiles(SRC);
    expect(eager.has(join(SRC, "layouts/MainLayout.vue"))).toBe(true);
    expect(eager.has(join(SRC, "components/Header.vue"))).toBe(true);
    const missing: string[] = [];
    for (const file of eager)
      for (const key of namedKeys(readFileSync(file, "utf8")))
        if (!has(split.entry, key)) missing.push(`${relative(SRC, file)}: ${key}`);
    expect(missing).toEqual([]);
  });

  it("loads, with each module, the section text of every key it names", () => {
    const missing: string[] = [];
    for (const file of sourceFiles) {
      const source = readFileSync(file, "utf8");
      const loaded = split.sectionsFor(source).map((s) => split.chunks[s]);
      for (const key of namedKeys(source))
        if (!has(split.entry, key) && !loaded.some((chunk) => has(chunk, key)))
          missing.push(`${relative(SRC, file)}: ${key}`);
    }
    expect(missing).toEqual([]);
  }, 60_000);

  it("puts every split key in the entry or in its own section chunk, and nothing else", () => {
    for (const key of leaves) {
      const section = key.split(".")[0];
      expect(has(split.entry, key) || has(split.chunks[section] ?? {}, key), key).toBe(true);
    }
  });

  it("names sections with plain characters, so the scan for keys finds them", () => {
    expect(Object.keys(en).filter((section) => !/^[\w-]+$/.test(section))).toEqual([]);
  });

  it("finds no tm() on a whole section, which gives an empty list while its text is not loaded", () => {
    const wholeSection = /\btm\(\s*["'`][\w-]+["'`]/;
    const found = sourceFiles.filter((file) => wholeSection.test(readFileSync(file, "utf8")));
    expect(found.map((file) => relative(SRC, file))).toEqual([]);
  });

  it("loads the target of every linked message (@:key) with the message", () => {
    const broken: string[] = [];
    const check = (payload: Messages, label: string) => {
      const values: string[] = [];
      const collect = (node: unknown) => {
        if (typeof node === "string") values.push(node);
        else if (node && typeof node === "object") Object.values(node).forEach(collect);
      };
      collect(payload);
      for (const value of values)
        for (const target of linkTargets(value)) {
          if (!has(split.entry, target) && !has(payload, target))
            broken.push(`${label}: ${target}`);
        }
    };
    check(split.entry, "entry");
    for (const [section, payload] of Object.entries(split.chunks)) check(payload, section);
    expect(broken).toEqual([]);
  });

  it("reads every link form vue-i18n compiles", () => {
    expect(linkTargets("Ask @:{'brand.aiSre'} now")).toEqual(["brand.aiSre"]);
    expect(linkTargets("@.lower:{ 'a.b' } and @.upper:a.c and @:(a.d)")).toEqual([
      "a.b",
      "a.c",
      "a.d",
    ]);
    const linked = Object.values(split.entry)
      .flatMap(function strings(node: unknown): string[] {
        return typeof node === "string"
          ? [node]
          : Object.values((node ?? {}) as Messages).flatMap(strings);
      })
      .flatMap(linkTargets);
    expect(linked).toContain("brand.autobot");
  });

  // A section with no source files around it: nothing is eager, so the entry is empty.
  const bare = mkdtempSync(join(tmpdir(), "locale-split-"));

  it("carries, in a section's text, the key its message links to", () => {
    const { chunks } = computeLocaleSplit(bare, {
      a: { x: "Open @:{'b.y'}" },
      b: { y: "Y", z: "Z" },
    });
    expect(chunks.a).toEqual({ a: { x: "Open @:{'b.y'}" }, b: { y: "Y" } });
  });

  it("fails the build when a linked key cannot load with its message", () => {
    expect(() =>
      computeLocaleSplit(bare, { a: { x: "Open @.lower:{'b.gone'}" }, b: { y: "Y" } }),
    ).toThrow("a: a.x -> b.gone");
  });

  it("serves the new text after an en-US.json edit on the dev server, and reloads every module", () => {
    const root = mkdtempSync(join(tmpdir(), "locale-split-dev-"));
    const enFile = join(root, "src/locales/languages/en-US.json");
    mkdirSync(join(root, "src/locales/languages"), { recursive: true });
    writeFileSync(enFile, JSON.stringify({ a: { x: "Old" } }));
    const [load] = localeSplitPlugin({ inject: true }) as any[];
    load.configResolved({ root });
    const ctx = { addWatchFile: vi.fn() };
    const section = "\0virtual:locale-section/a";
    expect(load.load.call(ctx, section)).toContain("Old");

    writeFileSync(enFile, JSON.stringify({ a: { x: "New" } }));
    const server = { moduleGraph: { invalidateAll: vi.fn() }, ws: { send: vi.fn() } };
    expect(load.handleHotUpdate({ file: enFile, server, modules: [] })).toEqual([]);
    expect(server.moduleGraph.invalidateAll).toHaveBeenCalled();
    expect(server.ws.send).toHaveBeenCalledWith({ type: "full-reload" });
    expect(load.load.call(ctx, section)).toContain("New");
    expect(load.load.call(ctx, `${enFile}?split`)).toBe("{}");

    // Another file's edit leaves the split alone.
    expect(load.handleHotUpdate({ file: join(root, "src/main.ts"), server, modules: [] })).toBe(
      undefined,
    );
    expect(server.moduleGraph.invalidateAll).toHaveBeenCalledTimes(1);
  });

  describe("build hooks", () => {
    const section = (name: string) => `\0virtual:locale-section/${name}`;
    const build = (inject = true) => {
      const root = mkdtempSync(join(tmpdir(), "locale-split-build-"));
      mkdirSync(join(root, "src/locales/languages"), { recursive: true });
      writeFileSync(
        join(root, "src/locales/languages/en-US.json"),
        JSON.stringify({ a: { x: "X" }, b: { y: "Y" } }),
      );
      const [load, attach] = localeSplitPlugin({ inject }) as any[];
      load.configResolved({ root });
      attach.configResolved({ root });
      const check = (bundle: Record<string, object>) =>
        attach.generateBundle.call(
          {
            error: (message: string) => {
              throw new Error(message);
            },
          },
          {},
          bundle,
        );
      return { load, attach, check, file: (name: string) => join(root, "src", name) };
    };
    const chunk = (
      fileName: string,
      code: string,
      {
        texts = [],
        ...rest
      }: { texts?: string[]; imports?: string[]; dynamicImports?: string[] } = {},
    ) => ({
      [fileName]: {
        type: "chunk",
        fileName,
        code,
        imports: [],
        moduleIds: [`/src/${fileName}`, ...texts.map(section)],
        ...rest,
      },
    });

    it.each(["Page.vue", "Page.vue?vue&type=script&setup=true&lang.ts", "page.ts"])(
      "attaches to %s the text of each section it names",
      (name) => {
        const { attach, file } = build();
        const code = 't("b.y"); t(`a.${name}`);';
        expect(attach.transform(code, file(name)).code).toBe(
          `${code}\nimport "virtual:locale-section/a";\nimport "virtual:locale-section/b";\n`,
        );
      },
    );

    it("splits the text on Windows, where the system writes paths with backslashes", async () => {
      const root = mkdtempSync(join(tmpdir(), "locale-split-windows-"));
      mkdirSync(join(root, "src/locales/languages"), { recursive: true });
      mkdirSync(join(root, "src/layouts"));
      const enFile = `${root}/src/locales/languages/en-US.json`;
      writeFileSync(enFile, JSON.stringify({ a: { x: "X", z: "Z" } }));
      writeFileSync(join(root, "src/main.ts"), 'import "./layouts/Menu.vue";');
      writeFileSync(join(root, "src/layouts/Menu.vue"), 't("a.x")');
      vi.resetModules();
      vi.doMock("node:path", async (original) => {
        const { win32, posix } = await original<typeof import("node:path")>();
        return { ...win32, win32, posix, default: win32 };
      });
      vi.doMock("node:fs", async (original) => {
        const fs = await original<typeof import("node:fs")>();
        const readdirSync = (dir: string, options: object) =>
          (fs.readdirSync(dir, options) as unknown as string[]).map((f) => f.replaceAll("/", "\\"));
        return { ...fs, readdirSync, default: { ...fs, readdirSync } };
      });
      try {
        const windows = await import("../../scripts/localeSplitPlugin");
        const [load, attach] = windows.localeSplitPlugin({ inject: true }) as any[];
        load.configResolved({ root });
        attach.configResolved({ root });
        const text = load.load.call({ addWatchFile: vi.fn() }, `${enFile}?split`);
        expect(JSON.parse(text)).toEqual({ a: { x: "X" } });
        expect(attach.transform('t("a.z")', `${root}/src/Page.vue`).code).toContain(
          section("a").slice(1),
        );
      } finally {
        vi.doUnmock("node:path");
        vi.doUnmock("node:fs");
        vi.resetModules();
      }
    });

    it("leaves alone a module that names no key, a style, a raw import, a library and a translation file", () => {
      const { attach, file } = build();
      const code = 't("a.x");';
      expect(attach.transform("const z = 1;", file("Page.vue"))).toBeNull();
      expect(attach.transform(code, file("Page.vue?vue&type=style&index=0&lang.css"))).toBeNull();
      expect(attach.transform(code, file("page.ts?raw"))).toBeNull();
      expect(attach.transform(code, file("node_modules/lib/index.js"))).toBeNull();
      expect(attach.transform(code, file("locales/languages/de-DE.json"))).toBeNull();
    });

    it("attaches and checks nothing under unit tests", () => {
      const { attach, check, file } = build(false);
      expect(attach.transform('t("a.x");', file("Page.vue"))).toBeNull();
      expect(() => check(chunk("page.js", 't("a.x")'))).not.toThrow();
    });

    it("fails the build when a chunk names a key whose text it does not load", () => {
      const { check } = build();
      expect(() => check(chunk("page.js", 't("a.x")'))).toThrow("page.js: a");
      expect(() => check(chunk("page.js", 't("a.x");t("b.y")', { texts: ["a"] }))).toThrow(
        /:\npage\.js: b$/,
      );
    });

    it("passes a chunk whose text comes through the chunks it imports", () => {
      const { check } = build();
      expect(() =>
        check({
          ...chunk("page.js", 't("a.x")', { imports: ["shared.js"] }),
          ...chunk("shared.js", "", { imports: ["text.js"] }),
          ...chunk("text.js", "", { texts: ["a"] }),
        }),
      ).not.toThrow();
    });

    it("does not count text that a chunk only loads later", () => {
      const { check } = build();
      expect(() =>
        check({
          ...chunk("page.js", 't("a.x")', { dynamicImports: ["text.js"] }),
          ...chunk("text.js", "", { texts: ["a"] }),
        }),
      ).toThrow("page.js: a");
    });

    it("fails on a section that en-US.json does not have", () => {
      const { load } = build();
      expect(() => load.load.call({ addWatchFile: vi.fn() }, section("gone"))).toThrow(
        'en-US.json has no split section "gone"',
      );
    });
  });
});
