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

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import useRoutes from "@/composables/shared/router";
import useEnvRoutes from "@/enterprise/composables/router";
import { setLanguage } from "@/utils/cookies";
import { stylesAfterOutline } from "../../scripts/bootPreloadPlugin";

const read = (path: string) => readFileSync(resolve(__dirname, "../..", path), "utf8");
const indexHtml = read("index.html");
const source = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script\s*>/gi)]
  .map((m) => m[1])
  .find((s) => s.includes("o2-boot"))!;

const boot = () => document.getElementById("o2-boot") as HTMLElement;
const listeners: [string, EventListener][] = [];

const run = (path: string) => {
  document.body.innerHTML = '<div id="o2-boot" hidden><div></div></div><div id="app"></div>';
  window.history.replaceState({}, "", path);
  const add = vi.spyOn(window, "addEventListener").mockImplementation((type, fn) => {
    listeners.push([type, fn as EventListener]);
  });
  new Function(source)();
  add.mockRestore();
  for (const [type, fn] of listeners) window.addEventListener(type, fn, true);
};

const failScript = (type: string) => {
  const script = document.createElement("script");
  script.type = type;
  document.body.append(script);
  script.dispatchEvent(new Event("error"));
};

describe("index.html app outline", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("userInfo", "x");
  });

  afterEach(() => {
    for (const [type, fn] of listeners.splice(0)) window.removeEventListener(type, fn, true);
    document.body.removeAttribute("style");
    window.history.replaceState({}, "", "/");
  });

  it.each(["/web/", "/web/logs?period=15m", "/logs", "/web/dashboards/view?print=false"])(
    "shows on the app page %s",
    (path) => {
      run(path);
      expect(boot().hidden).toBe(false);
    },
  );

  it("stays hidden for a signed-out visitor", () => {
    localStorage.clear();
    run("/web/logs");
    expect(boot().hidden).toBe(true);
  });

  it.each([
    "/web/dashboards/view?kiosk=true",
    "/web/dashboards/view?print=true",
    "/web/onboarding",
  ])("stays hidden on %s, which has no top bar and menu", (path) => {
    run(path);
    expect(boot().hidden).toBe(true);
  });

  it("stays hidden on every route outside the app layout", () => {
    const paths = [...useRoutes().parentRoutes, ...useEnvRoutes().parentRoutes].map(
      (r: { path: string }) => r.path,
    );
    expect(paths.length).toBeGreaterThan(5);
    for (const path of paths) {
      run(`/web${path.replace(/:\w+/g, "x")}`);
      expect(boot().hidden, path).toBe(true);
    }
  });

  it("uses the saved theme and its color, and ignores a broken one", () => {
    localStorage.setItem("theme", "dark");
    localStorage.setItem("customDarkColor", "#123456");
    run("/web/");
    expect(boot().dataset.theme).toBe("dark");
    expect(boot().style.getPropertyValue("--boot-theme")).toBe("#123456");

    localStorage.setItem("customDarkColor", "url(x)");
    run("/web/");
    expect(boot().style.getPropertyValue("--boot-theme")).toBe("#8B8DF0");
  });

  it("puts the menu on the right for a right-to-left language", () => {
    document.documentElement.dir = "ltr";
    setLanguage("de");
    run("/web/");
    expect(document.documentElement.dir).toBe("ltr");
    setLanguage("ar");
    run("/web/");
    expect(document.documentElement.dir).toBe("rtl");
    setLanguage("en-us");
    document.documentElement.dir = "ltr";
  });

  it("offers a reload when the bundle fails, and only while the outline is there", () => {
    run("/web/login");
    failScript("text/javascript");
    expect(boot().hidden).toBe(true);
    failScript("module");
    failScript("module");
    expect(boot().hidden).toBe(false);
    expect(boot().querySelectorAll("button")).toHaveLength(1);
  });

  it("matches the sizes and colors of the real layout", () => {
    expect(read("src/components/Header.vue")).toContain(
      "bg-surface-chrome-deeper flex h-10 w-full",
    );
    expect(read("src/lib/core/Navbar/ONavbar.vue")).toContain("w-[5.5rem]");
    expect(read("src/layouts/MainLayout.vue")).toContain("pe-2 pb-2 max-md:pe-0");
    expect(indexHtml).toContain("padding-block: 2.5rem 0.5rem");
    expect(indexHtml).toContain("padding-inline: 5.5rem 0.5rem");

    const dark = read("src/lib/styles/tokens/dark.css");
    const token = (name: string) => dark.match(new RegExp(`--d-${name}: (#[0-9a-f]{6})`))?.[1];
    expect(indexHtml).toContain(`--boot-chrome: ${token("chrome")}`);
    expect(indexHtml).toContain(`--boot-card: ${token("base")}`);
    expect(indexHtml).toContain(`--boot-border: ${token("border")}`);
  });

  it("moves the stylesheet behind the outline, so the outline paints first", () => {
    const html = stylesAfterOutline(
      indexHtml.replace("</head>", '<link rel="stylesheet" crossorigin href="./a.css">\n</head>'),
    );
    expect(html.match(/a\.css/g)).toHaveLength(1);
    expect(html.indexOf("a.css")).toBeGreaterThan(html.indexOf('id="o2-boot"'));
    expect(html.indexOf("a.css")).toBeLessThan(html.indexOf('<div id="app">'));
  });
});
