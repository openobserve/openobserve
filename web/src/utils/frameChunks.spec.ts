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
import useRoutes from "@/composables/shared/router";
import useEnvRoutes from "@/enterprise/composables/router";
import { frameChunks, OUTSIDE } from "../../scripts/frameChunks";

const graph: Record<string, string[]> = {
  "/app/src/main.ts": ["/app/src/entry.ts"],
  "/app/src/entry.ts": [],
  "/app/src/layouts/MainLayout.vue": [
    "/app/src/entry.ts",
    "/app/src/menu.ts",
    "/app/src/upgrade.ts",
    "/app/src/rows.ts",
    "/app/src/card.ts",
    "/app/node_modules/reka-ui/index.js",
  ],
  "/app/src/menu.ts": ["/app/src/input.ts"],
  "/app/src/input.ts": ["/app/src/text.ts"],
  "/app/src/text.ts": [],
  "/app/node_modules/reka-ui/index.js": [],
  "/app/src/views/Login.vue": ["/app/src/input.ts"],
  "/app/src/views/SharedChatView.vue": [],
  "/app/src/views/Dashboards/PublicDashboard.vue": [],
  "/app/src/views/HomeView.vue": ["/app/src/menu.ts"],
  "/app/src/components/dashboards/panels/LogsPanelRenderer.vue": ["/app/src/upgrade.ts"],
  "/app/src/components/dashboards/panels/AlertListPanelRenderer.vue": [],
  "/app/src/components/starterPacks/StarterPackTurnRows.vue": ["/app/src/rows.ts"],
  "/app/src/rows.ts": [],
  "/app/src/card.ts": [],
  "/app/src/upgrade.ts": [],
};
for (const page of OUTSIDE.flat()) graph[`/app${page}`] ??= [];
graph["/app/src/views/SlackLink.vue"] = ["/app/src/card.ts"];
const api = {
  getModuleIds: () => Object.keys(graph),
  getModuleInfo: (id: string) => ({ importedIds: graph[id] }),
};

describe("frameChunks", () => {
  const chunkOf = frameChunks();
  const of = (id: string) => chunkOf(id, api);

  it("groups the frame's own modules and leaves the entry, packages and pages alone", () => {
    expect(of("/app/src/layouts/MainLayout.vue")).toBe("app-frame-0000");
    expect(of("/app/src/menu.ts")).toBe("app-frame-0000");
    expect(of("/app/src/entry.ts")).toBeUndefined();
    expect(of("/app/node_modules/reka-ui/index.js")).toBeUndefined();
    expect(of("/app/src/views/HomeView.vue")).toBeUndefined();
  });

  it("keeps what a lazy part shares with the frame in the files of its page", () => {
    expect(of("/app/src/upgrade.ts")).toBe("app-frame-0010");
    expect(of("/app/src/rows.ts")).toBe("app-frame-0100");
    expect(of("/app/src/card.ts")).toBe("app-frame-0001");
  });

  it("lists every page that loads without the frame", () => {
    const routes = [...useRoutes().parentRoutes, ...useEnvRoutes().parentRoutes] as {
      path: string;
      component?: unknown;
    }[];
    const pages = routes.flatMap(
      ({ component }) => /\/src\/[^"'?]+\.vue/.exec(String(component))?.[0] ?? [],
    );
    expect(pages.length).toBeGreaterThan(10);
    expect(OUTSIDE.flat()).toEqual(expect.arrayContaining(pages));
  });

  it("keeps what Login shares with the frame, and all it imports, apart from the rest", () => {
    expect(of("/app/src/input.ts")).toBe("app-frame-1000");
    expect(of("/app/src/text.ts")).toBe("app-frame-1000");
  });
});
