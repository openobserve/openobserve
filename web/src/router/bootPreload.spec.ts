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

import { beforeEach, describe, expect, it } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";

import useOSRoutes from "@/composables/router";
import useSharedRoutes from "@/composables/shared/router";
import { mergeRoutes } from "@/utils/zincutils";
import { BOOT_ROUTES, bootPreloadScript } from "../../scripts/bootPreloadPlugin";

const chunk = (fileName: string, module: string, imports: string[] = [], css: string[] = []) => ({
  type: "chunk",
  fileName,
  facadeModuleId: module,
  moduleIds: [module],
  imports,
  viteMetadata: { importedCss: new Set(css) },
});

const chunks = [
  {
    ...chunk("assets/index.js", "/app/index.html", ["assets/vue.js"], ["assets/index.css"]),
    isEntry: true,
  },
  { type: "chunk", fileName: "assets/vue.js", moduleIds: ["/nm/vue.js"], imports: [] },
  chunk("assets/MainLayout.js", "/app/src/layouts/MainLayout.vue", [
    "assets/index.js",
    "assets/shared.js",
  ]),
  { type: "chunk", fileName: "assets/shared.js", moduleIds: ["/app/src/a.ts"], imports: [] },
  chunk(
    "assets/Logs.js",
    "/app/src/plugins/logs/Index.vue",
    ["assets/shared.js", "assets/vue.js"],
    ["assets/index.css", "assets/Logs.css"],
  ),
  // A page merged into a bigger chunk has no facade of its own.
  {
    type: "chunk",
    fileName: "assets/merged.js",
    moduleIds: ["/app/src/b.ts", "/app/src/views/HomeView.vue"],
    imports: [],
  },
];
const routes = { "": ["views/HomeView.vue"], logs: ["plugins/logs/Index.vue"] };

describe("boot preload script", () => {
  const added: Array<{ rel: string; as?: string; crossOrigin: string; href: string }> = [];
  let userInfo: string | null = "session";

  const run = (pathname: string) =>
    new Function("location", "localStorage", "document", bootPreloadScript(chunks, routes))(
      { pathname },
      { getItem: () => userInfo },
      { createElement: () => ({}), head: { appendChild: (link: never) => added.push(link) } },
    );

  beforeEach(() => {
    added.length = 0;
    userInfo = "session";
  });

  it("loads the app frame and the route's chunks once, without the files index.html already loads", () => {
    run("/web/logs");
    expect(added).toEqual([
      { rel: "modulepreload", crossOrigin: "", href: "./assets/MainLayout.js" },
      { rel: "modulepreload", crossOrigin: "", href: "./assets/Logs.js" },
      { rel: "preload", as: "style", crossOrigin: "", href: "./assets/Logs.css" },
      { rel: "modulepreload", crossOrigin: "", href: "./assets/shared.js" },
    ]);
  });

  it.each(["/web/", "/", "/observe/web/"])("reads %s as Home under any base path", (pathname) => {
    run(pathname);
    expect(added.map((l) => l.href)).toContain("./assets/merged.js");
  });

  it.each(["/web/logs/", "/observe/web/logs", "/logs"])("reads %s as Logs", (pathname) => {
    run(pathname);
    expect(added.map((l) => l.href)).toContain("./assets/Logs.js");
  });

  it.each(["/web/nope", "/web/logs/inspector", "/web/login", "/web/constructor", "/web"])(
    "does nothing on %s",
    (pathname) => {
      run(pathname);
      expect(added).toEqual([]);
    },
  );

  it("does nothing without a saved session, which goes to Login", () => {
    userInfo = null;
    run("/web/logs");
    expect(added).toEqual([]);
  });

  it("fails the build when a listed page is in no chunk", () => {
    expect(() => bootPreloadScript(chunks, { x: ["views/Gone.vue"] })).toThrow("views/Gone.vue");
  });
});

describe("BOOT_ROUTES", () => {
  const shared = useSharedRoutes();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: "/",
        component: {},
        children: mergeRoutes(shared.homeChildRoutes, useOSRoutes().homeChildRoutes),
      },
    ],
  });

  it.each(Object.entries(BOOT_ROUTES))("/%s renders with the listed modules", (path, modules) => {
    const pages = router
      .resolve(`/${path}`)
      .matched.slice(1)
      .map((r) => String(r.components?.default));
    expect(pages.length).toBeGreaterThan(0);
    pages.forEach((source, i) => expect(source).toContain(modules[i]));
  });
});
