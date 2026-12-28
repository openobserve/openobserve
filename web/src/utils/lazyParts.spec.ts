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

// These parts download on first use. One normal import of a part, even from a file the page imports, puts its code
// back into the page's first download, and nothing else looks broken.
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { eagerSourceFiles } from "../../scripts/localeSplitPlugin";

const SRC = resolve(__dirname, "..");
const LAZY_PARTS: Record<string, string[]> = {
  "views/HomeView.vue": [
    "views/UsageTab.vue",
    "views/PinnedDashboardTab.vue",
    "plugins/traces/ServiceGraphNodeSidePanel.vue",
    "components/dashboards/PanelSchemaRenderer.vue",
    "components/dashboards/panels/ChartRenderer.vue",
  ],
  "layouts/MainLayout.vue": [
    "components/starterPacks/StarterPackHeaderChip.vue",
    "components/announcements/AnnouncementBar.vue",
    "components/ai-assistant/shell/AssistantSidebarHost.vue",
    "enterprise/components/ServiceVersions/VersionCompareDrawerHost.vue",
  ],
  "components/starterPacks/StarterPackHeaderChip.vue": [
    "components/starterPacks/StarterPackDrawer.vue",
  ],
  "plugins/logs/Index.vue": [
    "plugins/logs/VisualizeLogsQuery.vue",
    "components/ingestion/FirstDataPanel.vue",
    "components/alerts/AnomalyOriginBanner.vue",
    "components/QueryPlanDialog.vue",
  ],
  "plugins/metrics/explorer/MetricsExplorer.vue": [
    "plugins/metrics/explorer/MetricsVisualize.vue",
    "plugins/metrics/AddToDashboard.vue",
  ],
  "components/dashboards/PanelSchemaRenderer.vue": [
    "components/dashboards/panels/CustomChartSandboxRenderer.vue",
    "utils/dashboard/convertCustomChartData.ts",
  ],
  "components/filterBar/filterProfiles.ts": ["utils/rum/productAnalyticsModel.ts"],
  "composables/shared/router.ts": ["views/Login.vue"],
};

describe("parts that load on first use", () => {
  it.each(Object.entries(LAZY_PARTS))("%s does not carry them", (page, parts) => {
    for (const file of [page, ...parts]) expect(existsSync(join(SRC, file)), file).toBe(true);
    const carried = eagerSourceFiles(SRC, [page]);
    expect(carried.size).toBeGreaterThan(1);
    const files = [...carried].map((file) => relative(SRC, file));
    expect(parts.filter((part) => files.includes(part))).toEqual([]);
  });

  it("shows the load error for every lazy Home tab", () => {
    const home = readFileSync(join(SRC, "views/HomeView.vue"), "utf8");
    const tabs = [...home.matchAll(/const (\w+) = defineAsyncComponent\(\{/g)].map((m) => m[1]);
    expect(tabs.length).toBeGreaterThan(1);
    // A tab missing from this check keeps its skeleton for ever when its download fails.
    expect(tabs.filter((tab) => !home.includes(`type !== ${tab}`))).toEqual([]);
  });

  it("sends every click on the Metrics Visualize pane through callVisualize", () => {
    const explorer = readFileSync(
      join(SRC, "plugins/metrics/explorer/MetricsExplorer.vue"),
      "utf8",
    );
    // A direct call does nothing while the pane downloads. The one left is the add-to-dashboard shortcut.
    expect(explorer.match(/visualizeRef\.value\?\.\w+\?\.\(/g)).toEqual([
      "visualizeRef.value?.onAddToDashboard?.(",
    ]);
  });

  it("ships every image glyph as a file, not inside the code", () => {
    const registry = readFileSync(join(SRC, "lib/forms/EmojiPicker/glyphRegistry.ts"), "utf8");
    const images = [...registry.matchAll(/from "(@\/assets\/[^"]+)"/g)].map((m) => m[1]);
    expect(images.length).toBeGreaterThan(0);
    expect(images.filter((image) => !image.includes("no-inline"))).toEqual([]);
  });
});
