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
import { join, resolve } from "node:path";

import { parse } from "@vue/compiler-sfc";
import { describe, expect, it } from "vitest";

import { iconRegistry } from "./OIcon.icons";

const SRC = resolve(__dirname, "../../..");

// Every page-level Import entry point, located by its data-test.
const IMPORT_BUTTONS: [file: string, dataTest: string][] = [
  ["components/alerts/AlertList.vue", "alert-import"],
  ["components/alerts/AlertList.vue", "alert-list-empty-import"],
  ["components/alerts/AlertsDestinationList.vue", "destination-import"],
  ["components/alerts/TemplateList.vue", "template-import"],
  ["components/fleet/FleetConfigurations.vue", "fleet-configurations-import"],
  ["components/functions/FunctionList.vue", "function-list-import-function-btn"],
  ["components/settings/ModelPricingList.vue", "model-pricing-import-btn"],
  ["components/settings/RegexPatternList.vue", "regex-pattern-list-import"],
  ["components/settings/SyntheticsLocationsList.vue", "synthetics-locations-import-btn"],
  ["enterprise/components/OnlineEvals.vue", "${activeTab}-import"],
  ["enterprise/views/AIObservability/DatasetsPage.vue", "ai-datasets-import-btn"],
  ["enterprise/views/AIObservability/DatasetDetailPage.vue", "ai-dataset-detail-upload-csv"],
  ["views/Dashboards/Dashboards.vue", "dashboard-import"],
  ["views/Functions.vue", "pipeline-list-import-pipeline-btn"],
  ["views/Security/SecurityIntel.vue", "security-intel-import"],
  ["views/Security/SecurityIntel.vue", "security-intel-import-file-item"],
  ["views/slos/SloList.vue", "slos-slolist-import"],
];

type TemplateNode = { type: number; props?: any[]; children?: TemplateNode[] };

function findByDataTest(node: TemplateNode, dataTest: string): TemplateNode | undefined {
  const matches = (node.props ?? []).some(
    (p) =>
      (p.name === "data-test" && p.value?.content === dataTest) ||
      (p.name === "bind" && p.arg?.content === "data-test" && p.exp?.content === `\`${dataTest}\``),
  );
  if (matches) return node;
  for (const child of node.children ?? []) {
    const found = findByDataTest(child, dataTest);
    if (found) return found;
  }
  return undefined;
}

const iconLeftOf = (file: string, dataTest: string) => {
  const { descriptor } = parse(readFileSync(join(SRC, file), "utf8"));
  const node = findByDataTest(descriptor.template!.ast as unknown as TemplateNode, dataTest);
  if (!node) return `missing ${dataTest}`;
  return node.props!.find((p) => p.name === "icon-left")?.value?.content;
};

describe("Import icon", () => {
  it.each(IMPORT_BUTTONS)("%s [%s] draws the shared Import glyph", (file, dataTest) => {
    expect(iconLeftOf(file, dataTest)).toBe("file-import");
  });

  it("points up, away from the down arrow Export and downloads draw", () => {
    const registry = iconRegistry as Record<string, unknown>;
    expect(registry["file-import"]).toBe(registry["upload-file"]);
    for (const down of ["download", "file-download", "arrow-downward"]) {
      expect(registry[down]).toBeDefined();
      expect(registry["file-import"]).not.toBe(registry[down]);
    }
  });
});
