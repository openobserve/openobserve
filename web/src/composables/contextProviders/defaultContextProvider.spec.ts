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

import { mount } from "@vue/test-utils";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { defineComponent, ref } from "vue";

import { useActiveFolderContext } from "./activeFolder";
import { createDefaultContextProvider } from "./defaultContextProvider";
import { contextRegistry } from "./registry";

describe("createDefaultContextProvider", () => {
  it.each([
    ["alertList", { folder: "team-1" }, "alerts"],
    ["reports", { folder: "team-1" }, "reports"],
    ["workflows", { folder: "team-1" }, "workflows"],
    ["synthetics", { folder: "team-1", section: "checks" }, "synthetics"],
    ["downtimes", { folder: "team-1" }, "downtimes"],
    ["addDowntime", { folder_id: "team-1", folder: "source" }, "downtimes"],
    ["aiPrompts", { folder: "team-1" }, "prompts"],
  ])("provides the selected folder for %s", async (name, query, type) => {
    const router = { currentRoute: { value: { name, query } } };
    const context = await createDefaultContextProvider(router, {}).getContext();
    expect(context).toMatchObject({ activeFolder: { type, id: "team-1" } });
  });

  it.each([
    ["logs", { folder: "team-1" }],
    ["synthetics", { folder: "team-1", section: "status-pages" }],
    ["addDowntime", { folder: "duplicate-source" }],
    ["reports", { folder: ["ambiguous", "team-1"] }],
  ])(
    "omits route %s folder data that cannot identify an active destination",
    async (name, query) => {
      const router = { currentRoute: { value: { name, query } } };
      const context = await createDefaultContextProvider(router, {}).getContext();
      expect(context).not.toHaveProperty("activeFolder");
    },
  );

  it("reads an editor's latest picker value and restores route context on close", async () => {
    const folder = ref("initial-folder");
    contextRegistry.register("default", {
      getContext: () => ({
        currentPage: "Reports",
        activeFolder: { type: "reports", id: "route-folder" },
      }),
    });
    const editor = mount(
      defineComponent({
        setup() {
          useActiveFolderContext("reports", () => folder.value);
          return () => null;
        },
      }),
    );
    try {
      folder.value = "chosen-folder";
      expect(await contextRegistry.getActiveContext()).toMatchObject({
        currentPage: "Reports",
        activeFolder: { type: "reports", id: "chosen-folder" },
      });
    } finally {
      editor.unmount();
    }
    await expect(contextRegistry.getActiveContext()).resolves.toMatchObject({
      activeFolder: { type: "reports", id: "route-folder" },
    });
  });

  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    contextRegistry.cleanup();
  });

  it("builds full route and organization context", () => {
    const router = {
      currentRoute: {
        value: {
          meta: { titleKey: "menu.search" },
          name: "logs",
          path: "/logs",
          fullPath: "/logs?stream=default",
          params: { id: "1" },
          query: { stream: "default" },
        },
      },
    };

    const store = {
      state: {
        selectedOrganization: {
          identifier: "org-1",
        },
      },
    };

    const provider = createDefaultContextProvider(router, store);
    const context = provider.getContext();

    expect(context).toEqual({
      currentPage: "Logs",
      routeName: "logs",
      routePath: "/logs",
      routeFullPath: "/logs?stream=default",
      routeParams: { id: "1" },
      routeQuery: { stream: "default" },
      organization_identifier: "org-1",
      request_timestamp: 1_700_000_000_000_000,
    });
  });

  it("falls back when route/store data is missing", () => {
    const provider = createDefaultContextProvider({}, {});
    const context = provider.getContext();

    expect(context.currentPage).toBe("unknown");
    expect(context.routeName).toBe("unknown");
    expect(context.routePath).toBe("/");
    expect(context.routeFullPath).toBe("/");
    expect(context.routeParams).toEqual({});
    expect(context.routeQuery).toEqual({});
    expect(context.organization_identifier).toBe("");
    expect(context.request_timestamp).toBe(1_700_000_000_000_000);
  });

  it.each([
    ["dashboards", "folder-123", "folder-123"],
    ["dashboards", "__favorites__", undefined],
    ["dashboards", "__public_links__", undefined],
    ["alertList", "folder-123", undefined],
  ])("reads the dashboard folder from %s with %s", async (name, folder, expected) => {
    const router = { currentRoute: { value: { name, query: { folder } } } };

    const context = await createDefaultContextProvider(router, {}).getContext();
    expect(context.dashboardFolderId).toBe(expected);
  });
});
