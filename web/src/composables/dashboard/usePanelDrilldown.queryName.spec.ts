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

import { describe, expect, it, vi } from "vitest";
import { gt } from "@/types/i18n";
import { usePanelDrilldown } from "./usePanelDrilldown";

vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      result_schema: () =>
        Promise.resolve({ data: { cross_links: { stream_links: [], org_links: [] } } }),
    },
  });
});

vi.mock("@/utils/zincutils", () => ({
  b64EncodeUnicode: (v: string) => `b64(${v})`,
  escapeSingleQuotes: (v: string) => v,
  useLocalOrganization: () => null,
  useLocalCurrentUser: () => null,
  useLocalTimezone: () => null,
}));

const popup = () => ({
  style: { display: "none", top: "", left: "" },
  offsetHeight: 20,
  offsetWidth: 40,
});

const deps = () => ({
  panelSchema: {
    value: {
      type: "line",
      queryType: "sql",
      config: {
        drilldown: [
          {
            name: "Link",
            type: "byUrl",
            targetBlank: true,
            data: { url: "https://example.com/?n=${series.__name}" },
          },
        ],
      },
      queries: [{ fields: { x: [], y: [], z: [], breakdown: [] }, query: "SELECT 1" }],
    },
  },
  variablesData: { value: { values: [] } },
  selectedTimeObj: {
    value: { start_time: new Date(0), end_time: new Date(3_600_000) },
  },
  metadata: { value: { queries: [{ query: "SELECT 1" }] } },
  data: { value: [] },
  panelData: {
    value: {
      options: {
        xAxis: [{ data: ["a"] }],
        series: [
          { name: "count", data: [1] },
          { name: "count (Query 2)", _matchName: "count", data: [2] },
        ],
      },
    },
  },
  filteredData: { value: [] },
  resultMetaData: { value: [[{ histogram_interval: 1 }]] },
  store: {
    state: { timezone: "UTC", selectedOrganization: { identifier: "org-1" }, zoConfig: {} },
    dispatch: vi.fn(),
  },
  route: { query: {} },
  router: { push: vi.fn() },
  emit: vi.fn(),
  allowAnnotationsAdd: { value: false },
  isAddAnnotationMode: { value: false },
  editAnnotation: vi.fn(),
  handleAddAnnotation: vi.fn(),
  chartPanelRef: {
    value: {
      offsetHeight: 300,
      offsetWidth: 300,
      getBoundingClientRect: () => ({ left: 0, top: 0 }),
    },
  },
  drilldownPopUpRef: { value: popup() },
  annotationPopupRef: { value: popup() },
  selectedAnnotationData: { value: null },
  isCursorOverPanel: { value: true },
  showErrorNotification: vi.fn(),
  t: gt,
});

describe("drilldown on a series named after its query", () => {
  it("hands ${series.__name} the name the series had before the query number", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const d = deps();
    const api = usePanelDrilldown(d as any);

    await api.onChartClick({
      componentType: "series",
      seriesIndex: 1,
      seriesName: "count (Query 2)",
      name: "a",
      dataIndex: 0,
      value: 2,
      event: { offsetX: 1, offsetY: 1 },
    });
    await api.openDrilldown(0);

    expect(openSpy).toHaveBeenCalledWith(
      "https://example.com/?n=count",
      "_blank",
      "noopener,noreferrer",
    );
    openSpy.mockRestore();
  });
});
