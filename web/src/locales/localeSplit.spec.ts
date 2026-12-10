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
import { describe, it, expect } from "vitest";
import { globSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { computeLocaleSplit, eagerSourceFiles } from "../../scripts/localeSplitPlugin";

type Messages = Record<string, unknown>;

const SRC = resolve(__dirname, "..");
const en = JSON.parse(readFileSync(join(SRC, "locales/languages/en-US.json"), "utf8")) as Messages;
const indexSource = readFileSync(join(SRC, "locales/index.ts"), "utf8");
const PRELOADED = [...indexSource.matchAll(/en-US\.json\?block=(\w+)/g)].map((m) => m[1]);
const split = computeLocaleSplit(SRC, en, PRELOADED);
const SPLIT = Object.keys(en).filter((s) => !PRELOADED.includes(s));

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
const KEY_LITERAL = new RegExp(`["'\`]((?:${SPLIT.join("|")})\\.[A-Za-z0-9_.-]*)`, "g");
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
    for (const key of leaves.filter((k) => SPLIT.includes(k.split(".")[0]))) {
      const section = key.split(".")[0];
      expect(has(split.entry, key) || has(split.chunks[section] ?? {}, key), key).toBe(true);
    }
    for (const section of PRELOADED) {
      expect(split.entry).not.toHaveProperty(section);
      expect(split.chunks).not.toHaveProperty(section);
    }
  });

  it("loads the target of every linked message (@:key) with the message", () => {
    const LINK = /@(?:\.[a-z]+)?:(?:\(([^)]+)\)|([A-Za-z0-9_.-]+))/g;
    const broken: string[] = [];
    const check = (payload: Messages, label: string) => {
      const values: string[] = [];
      const collect = (node: unknown) => {
        if (typeof node === "string") values.push(node);
        else if (node && typeof node === "object") Object.values(node).forEach(collect);
      };
      collect(payload);
      for (const value of values)
        for (const m of value.matchAll(LINK)) {
          const target = m[1] ?? m[2];
          const inPreloaded = PRELOADED.includes(target.split(".")[0]);
          if (!inPreloaded && !has(split.entry, target) && !has(payload, target))
            broken.push(`${label}: ${target}`);
        }
    };
    check(split.entry, "entry");
    for (const [section, payload] of Object.entries(split.chunks)) check(payload, section);
    expect(broken).toEqual([]);
  });

  it("uses the same preloaded blocks in vite.config.ts as main.ts loads before the first render", () => {
    const source = readFileSync(join(SRC, "../vite.config.ts"), "utf8");
    const listed = /const LAZY_LOCALE_BLOCKS = \[([^\]]*)\]/.exec(source)?.[1].match(/\w+/g);
    expect(listed?.sort()).toEqual([...PRELOADED].sort());
  });
});
