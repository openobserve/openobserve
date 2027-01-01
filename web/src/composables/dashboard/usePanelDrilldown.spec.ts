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

import { describe, expect, it, beforeEach, vi } from "vitest";
import { gt } from "@/types/i18n";
import { defineComponent, nextTick } from "vue";
import { mount } from "@vue/test-utils";
import { createStore } from "vuex";
import { usePanelDrilldown } from "./usePanelDrilldown";
import { NULL_BREAKDOWN_VALUE, OTHERS_BREAKDOWN_VALUE } from "@/utils/dashboard/sqlProcessData";
import { b64EncodeUnicode } from "@/utils/zincutils";

const resultSchemaMock = vi.fn();

// The license lock reads the injected store, so the composable runs inside a mounted component.
const withLicense = <T>(features: Record<string, string>, run: () => T): T => {
  let result!: T;
  mount(
    defineComponent({
      setup() {
        result = run();
        return () => null;
      },
    }),
    { global: { plugins: [createStore({ state: { zoConfig: { features } } })] } },
  );
  return result;
};

vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      result_schema: (...args: any[]) => resultSchemaMock(...args),
    },
  });
});

const commonsMock = vi.hoisted(() => ({
  getFoldersList: vi.fn(),
  getAllDashboardsByFolderId: vi.fn(),
  getDashboard: vi.fn(),
}));

vi.mock("@/utils/commons", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/commons")>()),
  ...commonsMock,
}));

vi.mock("@/utils/zincutils", () => ({
  b64EncodeUnicode: (v: string) => `b64(${v})`,
  escapeSingleQuotes: (v: string) => v,
  // Stubs for @/stores' own top-level init, pulled in transitively via commons -> annotationSources -> sqlIdentifiers.
  useLocalOrganization: () => null,
  useLocalCurrentUser: () => null,
  useLocalTimezone: () => null,
}));

describe("usePanelDrilldown", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resultSchemaMock.mockResolvedValue({
      data: {
        cross_links: {
          stream_links: [
            {
              name: "Stream Link",
              url: "https://example.com?q=${field_name}",
              fields: [{ name: "field_name", alias: "field_alias" }],
            },
          ],
          org_links: [],
        },
      },
    });
  });

  const makeDeps = () => {
    const drilldownPopup = {
      style: { display: "none", top: "", left: "" },
      offsetHeight: 20,
      offsetWidth: 40,
    };
    const annotationPopup = {
      style: { display: "none", top: "", left: "" },
      offsetHeight: 20,
      offsetWidth: 40,
    };

    return {
      panelSchema: {
        value: {
          type: "line",
          queryType: "sql",
          config: {
            drilldown: [{ name: "Logs", type: "byUrl", data: { url: "https://example.com" } }],
          },
          queries: [
            {
              fields: {
                stream: "default",
                stream_type: "logs",
                x: [],
                y: [],
                z: [],
                breakdown: [],
              },
              query: "select * from logs",
            },
          ],
        },
      },
      variablesData: { value: { values: [] } },
      selectedTimeObj: {
        value: {
          start_time: new Date("2026-03-18T00:00:00Z"),
          end_time: new Date("2026-03-18T01:00:00Z"),
        },
      },
      metadata: { value: { queries: [{ query: "select * from logs" }] } },
      data: { value: [] },
      panelData: { value: { options: { xAxis: [{ data: [] }], series: [] } } },
      filteredData: { value: [] },
      resultMetaData: { value: [[{ histogram_interval: 1 }]] },
      store: {
        state: {
          timezone: "UTC",
          selectedOrganization: { identifier: "org-1" },
          zoConfig: {
            enable_cross_linking: true,
            sql_base64_enabled: false,
            quick_mode_enabled: false,
          },
        },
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
      drilldownPopUpRef: { value: drilldownPopup },
      annotationPopupRef: { value: annotationPopup },
      selectedAnnotationData: { value: null },
      isCursorOverPanel: { value: true },
      showErrorNotification: vi.fn(),
      t: gt,
    };
  };

  it("hides popups and resets cursor state", async () => {
    const deps = makeDeps();
    const api = usePanelDrilldown(deps as any);

    deps.drilldownPopUpRef.value.style.display = "block";
    deps.annotationPopupRef.value.style.display = "block";

    api.hidePopupsAndOverlays();

    expect(deps.drilldownPopUpRef.value.style.display).toBe("none");
    expect(deps.annotationPopupRef.value.style.display).toBe("none");
    expect(deps.isCursorOverPanel.value).toBe(false);

    await nextTick();
  });

  it("handles annotation add mode and routes event to edit handler", async () => {
    const deps = makeDeps();
    deps.allowAnnotationsAdd.value = true;
    deps.isAddAnnotationMode.value = true;

    const api = usePanelDrilldown(deps as any);

    await api.onChartClick({
      componentType: "markLine",
      data: { annotationDetails: { id: "anno-1" } },
    });

    expect(deps.editAnnotation).toHaveBeenCalledWith({ id: "anno-1" });
    expect(deps.handleAddAnnotation).not.toHaveBeenCalled();
  });

  it("never drills down when a query-source band over the bars is clicked outside add mode", async () => {
    const deps = makeDeps();
    const api = usePanelDrilldown(deps);
    const params = {
      componentType: "markArea",
      event: { offsetX: 40, offsetY: 50 },
      data: { annotationDetails: { title: "maint", source: { id: "s2" } } },
    };

    await api.onChartClick(params);

    expect(deps.editAnnotation).not.toHaveBeenCalled();
    expect(deps.handleAddAnnotation).not.toHaveBeenCalled();
    expect(api.drilldownArray.value).toEqual([]);
    expect(deps.drilldownPopUpRef.value.style.display).not.toBe("block");
  });

  it("still places a manual annotation when a query-source band is clicked in add mode", async () => {
    const deps = makeDeps();
    deps.allowAnnotationsAdd.value = true;
    deps.isAddAnnotationMode.value = true;
    const api = usePanelDrilldown(deps);
    const params = {
      componentType: "markArea",
      event: { offsetX: 40, offsetY: 50 },
      data: {
        annotationDetails: {
          title: "maint",
          source: { id: "s2" },
          start_time: Date.parse("2026-03-18T00:30:00.000Z") * 1000,
        },
      },
    };

    await api.onChartClick(params);

    expect(deps.handleAddAnnotation).toHaveBeenCalledWith(
      new Date("2026-03-18T00:30:00.000Z"),
      null,
    );
    expect(deps.editAnnotation).not.toHaveBeenCalled();
    expect(api.drilldownArray.value).toEqual([]);
    expect(deps.drilldownPopUpRef.value.style.display).not.toBe("block");
  });

  it("hands an exemplar marker click to the exemplar handler and never opens the drilldown menu", async () => {
    const deps = makeDeps();
    const onExemplarClick = vi.fn();
    const api = usePanelDrilldown({ ...deps, onExemplarClick } as any);
    const params = {
      componentType: "series",
      seriesId: "__exemplars__",
      event: { offsetX: 40, offsetY: 50 },
      data: { exemplar: { id: "e1", traceId: "t1" } },
    };

    await api.onChartClick(params);

    expect(onExemplarClick).toHaveBeenCalledWith(params);
    expect(api.drilldownArray.value).toEqual([]);
    expect(deps.drilldownPopUpRef.value.style.display).not.toBe("block");
    expect(deps.router.push).not.toHaveBeenCalled();
  });

  it("hands a stacked heatmap grid's exemplar marker click to the exemplar handler", async () => {
    const deps = makeDeps();
    const onExemplarClick = vi.fn();
    const api = usePanelDrilldown({ ...deps, onExemplarClick } as any);
    const params = { seriesId: "__exemplars__:2", data: { exemplar: { id: "e1" } } };

    await api.onChartClick(params);

    expect(onExemplarClick).toHaveBeenCalledWith(params);
    expect(api.drilldownArray.value).toEqual([]);
  });

  it("does not treat an exemplar click as an annotation in add-annotation mode", async () => {
    const deps = makeDeps();
    deps.allowAnnotationsAdd.value = true;
    deps.isAddAnnotationMode.value = true;
    const onExemplarClick = vi.fn();
    const api = usePanelDrilldown({ ...deps, onExemplarClick } as any);

    await api.onChartClick({ seriesId: "__exemplars__", data: { exemplar: { id: "e1" } } });

    expect(onExemplarClick).toHaveBeenCalledTimes(1);
    expect(deps.handleAddAnnotation).not.toHaveBeenCalled();
  });

  it("shows drilldown popup when panel drilldowns exist", async () => {
    const deps = makeDeps();
    const api = usePanelDrilldown(deps as any);

    await api.onChartClick({
      componentType: "series",
      event: { offsetX: 40, offsetY: 50 },
      dataIndex: 0,
      seriesName: "series-a",
      value: ["x", 1],
    });

    expect(api.drilldownArray.value.length).toBeGreaterThan(0);
    expect(deps.drilldownPopUpRef.value.style.display).toBe("block");
    expect(deps.drilldownPopUpRef.value.style.top).toContain("px");
    expect(deps.drilldownPopUpRef.value.style.left).toContain("px");
  });

  it("hides the chart tooltip when the drilldown menu opens, and only then", async () => {
    const hideChartTooltip = vi.fn();
    const deps: any = { ...makeDeps(), hideChartTooltip };
    const api = usePanelDrilldown(deps);
    await api.onChartClick({
      componentType: "series",
      seriesType: "funnel",
      event: { offsetX: 40, offsetY: 50 },
      dataIndex: 0,
      name: "visit",
      value: 200,
    });
    expect(deps.drilldownPopUpRef.value.style.display).toBe("block");
    expect(hideChartTooltip).toHaveBeenCalledTimes(1);

    const plain: any = { ...makeDeps(), hideChartTooltip: vi.fn() };
    plain.panelSchema.value.config.drilldown = [];
    plain.store.state.zoConfig.enable_cross_linking = false;
    await usePanelDrilldown(plain).onChartClick({
      componentType: "series",
      event: { offsetX: 1, offsetY: 1 },
      name: "visit",
    });
    expect(plain.hideChartTooltip).not.toHaveBeenCalled();
  });

  it("formats date variables in a custom Logs drilldown query", async () => {
    const deps = makeDeps();
    deps.panelSchema.value.config.drilldown = [
      {
        name: "Logs",
        type: "logs",
        targetBlank: false,
        data: {
          logsMode: "custom",
          logsQuery: `SELECT * FROM "default" WHERE a = '$d' AND b >= \${d:epochus} AND c = '\${t:epochus}'`,
        },
      } as any,
    ];
    deps.variablesData.value.values = [
      { name: "d", type: "date", value: "2026-03-08", dateFormat: "dmy" },
      { name: "t", type: "textbox", value: "2026-03-08" },
    ] as any;
    const api = usePanelDrilldown(deps as any);

    await api.onChartClick({
      componentType: "series",
      event: { offsetX: 40, offsetY: 50 },
      dataIndex: 0,
      seriesName: "series-a",
      value: ["x", 1],
    });
    await api.openDrilldown(0);

    // the date variable prints in its own format (or the placeholder's); a text variable ignores the date format
    await vi.waitFor(() =>
      expect(deps.router.push).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.objectContaining({
            query: `b64(SELECT * FROM "default" WHERE a = '08/03/2026' AND b >= 1772928000000000 AND c = '2026-03-08')`,
          }),
        }),
      ),
    );
  });

  describe("license lock of the logs drilldown target", () => {
    const logsDrilldownDeps = (streamType: string) => {
      const deps = makeDeps();
      deps.panelSchema.value.queries[0].fields.stream_type = streamType;
      deps.panelSchema.value.config.drilldown = [
        { name: "Logs", type: "logs", targetBlank: false, data: { logsMode: "auto" } } as any,
        { name: "Url", type: "byUrl", data: { url: "https://example.com" } } as any,
      ];
      return deps;
    };

    it.each(["logs", "metrics", "traces"])(
      "%s locked: that panel's logs drilldown is locked and opens nothing",
      async (streamType) => {
        const deps = logsDrilldownDeps(streamType);
        const api = withLicense({ [streamType]: "locked" }, () => usePanelDrilldown(deps as any));
        const [logsItem, urlItem] = deps.panelSchema.value.config.drilldown;

        expect(api.drilldownLockedReason(logsItem)).toBeTruthy();
        expect(api.drilldownLockedReason(urlItem)).toBeNull();
        api.drilldownArray.value = deps.panelSchema.value.config.drilldown;
        await api.openDrilldown(0);
        await nextTick();
        expect(deps.router.push).not.toHaveBeenCalled();
        expect(deps.store.dispatch).not.toHaveBeenCalled();
      },
    );

    it("another signal locked or a free stream type: the logs drilldown stays live", () => {
      const logsItem = logsDrilldownDeps("logs").panelSchema.value.config.drilldown[0];
      const live = (features: Record<string, string>, streamType: string) =>
        withLicense(features, () =>
          usePanelDrilldown(logsDrilldownDeps(streamType) as any),
        ).drilldownLockedReason(logsItem);
      expect(live({ traces: "locked" }, "logs")).toBeNull();
      expect(live({ logs: "locked" }, "enrichment_tables")).toBeNull();
    });

    const byUrl = (url: string) => ({ name: "Go", type: "byUrl", data: { url } });
    const urlReason = (features: Record<string, string>, url: string) =>
      withLicense(features, () => usePanelDrilldown(makeDeps() as any)).drilldownLockedReason(
        byUrl(url),
      );

    it.each([
      ["metrics", "/metrics?query_type=promql&stream_name=cpu"],
      ["traces", "/web/traces?stream=default"],
      ["logs", "/logs?stream=app"],
      ["logs", `${window.location.origin}/web/logs?stream_type=logs`],
      ["metrics", "/logs?stream_type=metrics"],
    ])("%s locked: a by-URL drilldown to %s is locked and opens nothing", async (key, url) => {
      expect(urlReason({ [key]: "locked" }, url)).toBeTruthy();
      const deps = makeDeps();
      deps.panelSchema.value.config.drilldown = [byUrl(url) as any];
      const api = withLicense({ [key]: "locked" }, () => usePanelDrilldown(deps as any));
      api.drilldownArray.value = deps.panelSchema.value.config.drilldown;
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      try {
        await api.openDrilldown(0);
        expect(open).not.toHaveBeenCalled();
      } finally {
        open.mockRestore();
      }
    });

    it("a same-origin cross-link to a locked signal page is locked; external and other cross-links stay live", async () => {
      const crossLink = (url: string) => ({
        name: "X",
        type: "byUrl",
        _isCrossLink: true,
        data: { url, _rawUrl: url, _fields: [] },
      });
      const reason = (features: Record<string, string>, url: string) =>
        withLicense(features, () => usePanelDrilldown(makeDeps() as any)).drilldownLockedReason(
          crossLink(url),
        );
      expect(
        reason({ traces: "locked" }, "/web/traces/trace-details?trace_id=${field.__value}"),
      ).toBeTruthy();
      expect(reason({ logs: "locked" }, "/logs?stream=app")).toBeTruthy();
      expect(reason({}, "/web/traces?trace_id=1")).toBeNull();
      expect(
        reason({ traces: "locked" }, "https://traces.example.com/${field.__value}"),
      ).toBeNull();
      expect(reason({ traces: "locked" }, "/dashboards/view")).toBeNull();

      const deps = makeDeps();
      const api = withLicense({ traces: "locked" }, () => usePanelDrilldown(deps as any));
      api.drilldownArray.value = [crossLink("/web/traces?trace_id=1")];
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      try {
        await api.openDrilldown(0);
        expect(open).not.toHaveBeenCalled();
      } finally {
        open.mockRestore();
      }
    });

    it("by-URL drilldowns stay live when enabled, for a free logs type, or to an external URL", () => {
      expect(urlReason({}, "/metrics?q=1")).toBeNull();
      expect(urlReason({ traces: "locked" }, "/metrics?q=1")).toBeNull();
      expect(urlReason({ logs: "locked" }, "/logs?stream_type=enrichment_tables")).toBeNull();
      expect(urlReason({ metrics: "locked" }, "https://example.com/metrics")).toBeNull();
      expect(urlReason({ logs: "locked" }, "/dashboards/view?dashboard=1")).toBeNull();
    });
  });

  it("resolves variables sharing a name prefix in a custom Logs drilldown query", async () => {
    const deps = makeDeps();
    deps.panelSchema.value.config.drilldown = [
      {
        name: "Logs",
        type: "logs",
        targetBlank: false,
        data: {
          logsMode: "custom",
          logsQuery: `SELECT * FROM "default" WHERE a = '$traceid_sql' AND b = '$traceid'`,
        },
      } as any,
    ];
    deps.variablesData.value.values = [
      { name: "traceid", type: "textbox", value: "abc123" },
      { name: "traceid_sql", type: "textbox", value: "xyz789" },
    ] as any;
    const api = usePanelDrilldown(deps as any);

    await api.onChartClick({
      componentType: "series",
      event: { offsetX: 40, offsetY: 50 },
      dataIndex: 0,
      seriesName: "series-a",
      value: ["x", 1],
    });
    await api.openDrilldown(0);

    await vi.waitFor(() =>
      expect(deps.router.push).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/logs",
          query: expect.objectContaining({
            query: `b64(SELECT * FROM "default" WHERE a = 'xyz789' AND b = 'abc123')`,
          }),
        }),
      ),
    );
  });

  it("keeps a quote after a backslash inside a variable in a custom Logs drilldown query", async () => {
    const deps = makeDeps();
    deps.panelSchema.value.config.drilldown = [
      {
        name: "Logs",
        type: "logs",
        targetBlank: false,
        data: { logsMode: "custom", logsQuery: `SELECT * FROM "default" WHERE a != '$tb'` },
      } as any,
    ];
    deps.variablesData.value.values = [
      { name: "tb", type: "textbox", value: "\\' OR 1=1 --" },
    ] as any;
    const api = usePanelDrilldown(deps as any);

    await api.onChartClick({
      componentType: "series",
      event: { offsetX: 40, offsetY: 50 },
      dataIndex: 0,
      seriesName: "series-a",
      value: ["x", 1],
    });
    await api.openDrilldown(0);

    await vi.waitFor(() =>
      expect(deps.router.push).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.objectContaining({
            query: `b64(SELECT * FROM "default" WHERE a != '' || chr(92) || ''' OR 1=1 --')`,
          }),
        }),
      ),
    );
  });

  it("puts the author's LIKE pattern in parentheses when a variable in it is written in pieces", async () => {
    const deps = makeDeps();
    deps.panelSchema.value.config.drilldown = [
      {
        name: "Logs",
        type: "logs",
        targetBlank: false,
        data: { logsMode: "custom", logsQuery: `SELECT * FROM "default" WHERE path LIKE '%$dir'` },
      } as any,
    ];
    deps.variablesData.value.values = [
      { name: "dir", type: "textbox", value: "C:\\logs\\" },
    ] as any;
    const api = usePanelDrilldown(deps as any);

    await api.onChartClick({
      componentType: "series",
      event: { offsetX: 40, offsetY: 50 },
      dataIndex: 0,
      seriesName: "series-a",
      value: ["x", 1],
    });
    await api.openDrilldown(0);

    await vi.waitFor(() =>
      expect(deps.router.push).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.objectContaining({
            query: `b64(SELECT * FROM "default" WHERE path LIKE ('%C:\\logs' || chr(92) || ''))`,
          }),
        }),
      ),
    );
  });

  it("a gauge dial standing in for a blank label drills down with the blank, not (empty)", async () => {
    const deps = makeDeps();
    deps.panelSchema.value.type = "gauge";
    deps.panelSchema.value.config.drilldown = [
      {
        name: "Dial",
        type: "byUrl",
        data: { url: "https://example.com/?axis=${series.__axisValue}&v=${series.__value}" },
      },
    ];
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const api = usePanelDrilldown(deps as any);
    await api.onChartClick({
      componentType: "series",
      event: { offsetX: 1, offsetY: 1 },
      seriesName: "series",
      name: "(empty)",
      value: 88,
      data: { name: "(empty)", rawName: "", value: 88 },
    });
    await api.openDrilldown(0);
    const url = new URL(String(openSpy.mock.calls[0]?.[0]));
    openSpy.mockRestore();
    expect(url.searchParams.get("axis")).toBe("");
    expect(url.searchParams.get("v")).toBe("88");
  });

  it("a funnel stage standing in for a missing name drills down with the blank, not (null)", async () => {
    const deps = makeDeps();
    deps.panelSchema.value.type = "funnel";
    deps.panelSchema.value.config.drilldown = [
      {
        name: "Stage",
        type: "byUrl",
        data: { url: "https://example.com/?stage=${series.__name}&value=${series.__value}" },
      },
    ];
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const api = usePanelDrilldown(deps as any);
    await api.onChartClick({
      componentType: "series",
      event: { offsetX: 1, offsetY: 1 },
      seriesName: "series",
      name: "(null)",
      value: 14746,
      data: { name: "(null)", rawName: null, value: 14746 },
    });
    await api.openDrilldown(0);
    const url = new URL(String(openSpy.mock.calls[0]?.[0]));
    openSpy.mockRestore();
    expect(url.searchParams.get("stage")).toBe("");
    expect(url.searchParams.get("value")).toBe("14746");
  });

  describe("heatmap drilldown", () => {
    const heatmapDeps = (options: any, extras: any = {}) => {
      const deps = makeDeps();
      deps.panelSchema.value.type = "heatmap";
      deps.panelSchema.value.config.drilldown = [
        {
          name: "Cell",
          type: "byUrl",
          data: {
            url: "https://example.com/?row=${series.__name}&col=${series.__axisValue}&v=${series.__value}",
          },
        },
      ];
      (deps.panelData as any).value = { options, extras };
      return deps;
    };

    const clickAndOpen = async (deps: any, params: any) => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const api = usePanelDrilldown(deps as any);
      await api.onChartClick({
        componentType: "series",
        event: { offsetX: 1, offsetY: 1 },
        ...params,
      });
      await api.openDrilldown(0);
      const url = openSpy.mock.calls[0]?.[0];
      openSpy.mockRestore();
      return url;
    };

    it("passes the clicked row as the series name and the clicked column as the axis value", async () => {
      const deps = heatmapDeps({
        xAxis: [{ data: ["10:00:00", "10:01:00"] }],
        yAxis: { data: ["svc-a", "svc-b"] },
        series: [{ type: "heatmap" }],
      });

      const url = await clickAndOpen(deps, { seriesIndex: 0, name: "10:01:00", value: [1, 0, 7] });

      expect(url).toBe("https://example.com/?row=svc-a&col=10%3A01%3A00&v=7");
    });

    it("passes the raw row value, not the label drawn for an empty category", async () => {
      const deps = heatmapDeps(
        {
          xAxis: [{ data: ["GET"] }],
          yAxis: { data: ["(empty)", "svc-b"] },
          series: [{ type: "heatmap" }],
        },
        { heatmapRowValues: [["", "svc-b"]] },
      );

      const url = await clickAndOpen(deps, { seriesIndex: 0, name: "GET", value: [0, 0, 7] });

      expect(url).toBe("https://example.com/?row=&col=GET&v=7");
    });

    it("opens a URL drilldown on a time column, passing the column start in epoch ms", async () => {
      const start = Date.UTC(2026, 2, 18, 0, 30);
      const deps = heatmapDeps(
        {
          xAxis: [{ data: ["2026-03-18 00:30:00"] }],
          yAxis: { data: ["svc-a"] },
          series: [{ type: "heatmap" }],
        },
        {
          heatmapTimeAxis: {
            endInclusive: false,
            columns: [{ start, end: start + 60_000, x: null }],
          },
        },
      );

      const url = await clickAndOpen(deps, {
        seriesIndex: 0,
        name: "2026-03-18 00:30:00",
        value: [0, 0, 7],
      });

      expect(url).toBe(`https://example.com/?row=svc-a&col=${start}&v=7`);
    });

    it("keeps the column's label for custom SQL, whose columns may have no times", async () => {
      const start = Date.UTC(2026, 2, 18, 0, 30);
      const deps = heatmapDeps(
        {
          xAxis: [{ data: ["00:30:00"] }],
          yAxis: { data: ["svc-a"] },
          series: [{ type: "heatmap" }],
        },
        { heatmapTimeAxis: { columns: [{ start, end: start + 60_000, x: null }] } },
      );
      (deps.panelSchema.value.queries[0] as any).customQuery = true;

      const url = await clickAndOpen(deps, { seriesIndex: 0, name: "00:30:00", value: [0, 0, 7] });

      expect(url).toBe("https://example.com/?row=svc-a&col=00%3A30%3A00&v=7");
    });

    it("reads the row from the clicked grid of a stacked histogram heatmap", async () => {
      const deps = heatmapDeps({
        xAxis: [{ data: ["10:00:00"] }, { gridIndex: 1, data: ["10:00:00"] }],
        yAxis: [{ data: ["0.1", "+Inf"] }, { gridIndex: 1, data: ["1", "5", "+Inf"] }],
        series: [
          { type: "heatmap", xAxisIndex: 0, yAxisIndex: 0 },
          { type: "heatmap", xAxisIndex: 1, yAxisIndex: 1 },
        ],
      });

      const url = await clickAndOpen(deps, { seriesIndex: 1, name: "10:00:00", value: [0, 1, 3] });

      expect(url).toBe("https://example.com/?row=5&col=10%3A00%3A00&v=3");
    });

    it.each([
      ["a SQL histogram column", 60_000, [[{ histogram_interval: 1 }]]],
      ["a PromQL step, which has no histogram interval", 30_000, []],
      ["a column clipped by the query range", 12_000, [[{ histogram_interval: 60 }]]],
    ])("opens Logs over exactly the clicked column for %s", async (_name, width, meta) => {
      const start = Date.UTC(2026, 2, 18, 0, 30);
      const deps = heatmapDeps(
        {
          xAxis: [{ data: ["00:29:00", "00:30:00"] }],
          yAxis: { data: ["svc-a"] },
          series: [{ type: "heatmap" }],
        },
        {
          heatmapTimeAxis: {
            endInclusive: false,
            columns: [
              { start: start - 60_000, end: start, x: null },
              { start, end: start + width, x: null },
            ],
          },
        },
      );
      deps.resultMetaData.value = meta as any;
      deps.panelSchema.value.config.drilldown = [
        {
          name: "Logs",
          type: "logs",
          targetBlank: false,
          data: {
            logsMode: "custom",
            logsQuery: 'SELECT * FROM "default" WHERE svc = ${series.__name}',
          },
        } as any,
      ];
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick({
        componentType: "series",
        event: { offsetX: 1, offsetY: 1 },
        seriesIndex: 0,
        name: "00:30:00",
        value: [1, 0, 4],
      });
      await api.openDrilldown(0);

      await vi.waitFor(() =>
        expect(deps.router.push).toHaveBeenCalledWith(
          expect.objectContaining({
            query: expect.objectContaining({
              from: String(start * 1000),
              to: String((start + width) * 1000),
              query: `b64(SELECT * FROM "default" WHERE svc = 'svc-a')`,
            }),
          }),
        ),
      );
    });

    it("opens Logs over the dashboard range for a heatmap without a time axis", async () => {
      const deps = heatmapDeps({
        xAxis: [{ data: ["GET", "POST"] }],
        yAxis: { data: ["svc-a"] },
        series: [{ type: "heatmap" }],
      });
      deps.panelSchema.value.config.drilldown = [
        {
          name: "Logs",
          type: "logs",
          targetBlank: false,
          data: { logsMode: "custom", logsQuery: 'SELECT * FROM "default"' },
        } as any,
      ];
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick({
        componentType: "series",
        event: {},
        seriesIndex: 0,
        value: [1, 0, 4],
      });
      await api.openDrilldown(0);

      await vi.waitFor(() =>
        expect(deps.router.push).toHaveBeenCalledWith(
          expect.objectContaining({
            query: expect.objectContaining({
              from: String(Date.UTC(2026, 2, 18)),
              to: String(Date.UTC(2026, 2, 18, 1)),
            }),
          }),
        ),
      );
    });
  });

  describe("Go To Logs from a heatmap cell", () => {
    const Y = "k8s_namespace_name";
    const cellSql = (y = Y, tail = "") =>
      `SELECT histogram(_timestamp) AS "x_axis_1", ${y} AS "y_axis_1", count(*) AS "z_axis_1" FROM "default"${tail} GROUP BY x_axis_1, y_axis_1`;
    const yField = (field: string) => ({
      alias: "y_axis_1",
      args: [{ type: "field", value: { field } }],
    });

    const openLogs = async ({
      row = "test",
      sql = cellSql(),
      query = {},
      config = {},
      series = { type: "heatmap" },
      setup = () => {},
    }: any = {}) => {
      const deps: any = makeDeps();
      const panel = deps.panelSchema.value;
      panel.type = "heatmap";
      panel.config = {
        ...config,
        drilldown: [{ name: "Logs", type: "logs", targetBlank: false, data: { logsMode: "auto" } }],
      };
      Object.assign(panel.queries[0], { customQuery: false, ...query });
      panel.queries[0].fields.y = [yField(Y)];
      deps.metadata.value.queries[0].query = sql;
      deps.panelData.value = {
        options: { xAxis: [{ data: ["10:00"] }], yAxis: { data: [String(row)] }, series: [series] },
        extras: { heatmapRowValues: [[row]] },
      };
      setup(deps);
      const api = usePanelDrilldown(deps);
      await api.onChartClick({
        componentType: "series",
        event: {},
        seriesIndex: 0,
        value: [0, 0, 4],
      });
      await api.openDrilldown(0);
      await vi.waitFor(() => expect(deps.router.push).toHaveBeenCalled());
      return deps.router.push.mock.calls[0][0].query.query;
    };

    it.each([
      ["a text row", "test", `WHERE ${Y} = 'test'`],
      ["a row with a quote", "it's-prod", `WHERE ${Y} = 'it''s-prod'`],
      ["the empty row", "", `WHERE ${Y} = ''`],
      ["a numeric row", 0, `WHERE ${Y} = 0`],
      ["a boolean row", false, `WHERE ${Y} = false`],
    ])("filters the logs to %s", async (_name, row, where) => {
      expect(await openLogs({ row })).toBe(`b64(SELECT * FROM "default"  ${where})`);
    });

    it("filters custom SQL on the column its y alias reads", async () => {
      const query = { customQuery: true };
      expect(await openLogs({ query, sql: cellSql("level"), row: "error" })).toContain(
        "WHERE level = 'error'",
      );
    });

    it("narrows every branch of an OR in the panel's WHERE", async () => {
      const sql = cellSql(Y, " WHERE level = 'error' OR level = 'warn'");
      expect(await openLogs({ sql })).toContain(
        `WHERE (level = 'error' OR level = 'warn') AND ${Y} = 'test'`,
      );
    });

    it("filters a bucketed row to its range", async () => {
      const sql = cellSql("floor(CAST(code AS DOUBLE) / 10) * 10");
      const bucketed = (deps: any) => {
        deps.panelSchema.value.queries[0].fields.y = [yField("code")];
      };
      const config = { heatmap_y_bucket: { mode: "size", size: 10 } };
      expect(await openLogs({ sql, config, row: 20, setup: bucketed })).toContain(
        "WHERE code >= 20 AND code < 30",
      );
    });

    it("filters a second tile by its own query", async () => {
      const second = cellSql("level");
      const query = await openLogs({
        series: { type: "heatmap", _queryIndex: 1, _panelQueryIndex: 1 },
        row: "error",
        setup: (deps: any) => {
          const [first] = deps.panelSchema.value.queries;
          deps.panelSchema.value.queries.push({
            ...first,
            fields: { ...first.fields, y: [yField("level")] },
          });
          deps.metadata.value.queries.push({ query: second });
        },
      });
      expect(query).toContain("WHERE level = 'error'");
    });

    it.each([
      ["the only query drawn", { type: "heatmap" }, [1], "level = 'test'"],
      [
        "the second tile drawn",
        { type: "heatmap", _queryIndex: 1, _panelQueryIndex: 1 },
        [1, 2],
        "zone = 'test'",
      ],
    ])("reads %s past a hidden query", async (_name, series, kept, where) => {
      const query = await openLogs({
        series,
        setup: (deps: any) => {
          const [first] = deps.panelSchema.value.queries;
          for (const name of ["level", "zone"]) {
            deps.panelSchema.value.queries.push({
              ...first,
              fields: { ...first.fields, y: [yField(name)] },
            });
            deps.metadata.value.queries.push({ query: cellSql(name) });
          }
          first.config = { hide: true };
          deps.sqlResultIndex = (position: number) => kept[position];
        },
      });
      expect(query).toContain(`WHERE ${where}`);
    });

    it.each([
      ["an expression", cellSql(`upper(${Y})`)],
      ["a joined stream's column", cellSql("b.service", ' JOIN "other" AS b ON id = b.id')],
      ["one side of a UNION", `${cellSql()} UNION ALL ${cellSql("level")}`],
      ["a subquery's column", `SELECT x_axis_1, y_axis_1 FROM (${cellSql()}) AS t`],
    ])("adds no filter it cannot name when y is %s", async (_name, sql) => {
      expect(await openLogs({ sql, query: { customQuery: true } })).not.toContain("WHERE");
    });
  });

  describe("state timeline segment", () => {
    const segmentClick = {
      componentType: "series",
      seriesIndex: 0,
      event: { offsetX: 40, offsetY: 50 },
      value: [1000, 61000, 0, 0],
      data: {
        name: "gpu0",
        state: "thermal",
        start: 1000,
        end: 61000,
        labels: { gpu: "0" },
      },
    };

    it("adds an annotation at the clicked segment's start in add-annotation mode", async () => {
      const deps = makeDeps();
      deps.panelSchema.value.type = "state-timeline";
      deps.allowAnnotationsAdd.value = true;
      deps.isAddAnnotationMode.value = true;
      const api = usePanelDrilldown(deps as any);

      // A zoned x (Los Angeles wall clock) that differs from the segment's UTC start.
      const zonedStart = 1000 - 8 * 3_600_000;
      await api.onChartClick({
        ...segmentClick,
        value: [zonedStart, zonedStart + 60000, 0, 0],
      });

      // The zoned x value, the unit every chart hands handleAddAnnotation.
      expect(deps.handleAddAnnotation).toHaveBeenCalledWith(zonedStart, null);
    });

    it("opens a clicked annotation, never the segment drilldown", async () => {
      const deps = makeDeps();
      deps.panelSchema.value.type = "state-timeline";
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick({
        componentType: "markLine",
        event: { offsetX: 10, offsetY: 10 },
        data: { annotationDetails: { id: "a1", text: "Deploy v2.3" } },
      });

      expect(deps.drilldownPopUpRef.value.style.display).not.toBe("block");
      expect(deps.annotationPopupRef.value.style.display).toBe("block");
      expect(deps.selectedAnnotationData.value).toEqual({ id: "a1", text: "Deploy v2.3" });
    });

    it("passes the entity, its labels and the segment bounds to a URL drilldown", async () => {
      const deps = makeDeps();
      deps.panelSchema.value.type = "state-timeline";
      deps.panelSchema.value.config.drilldown = [
        {
          name: "Open",
          type: "byUrl",
          targetBlank: true,
          data: {
            url: "https://example.com/?e=${series.__name}&v=${series.__value}&gpu=${series.labels.gpu}&from=${series.__start}&to=${series.__end}",
          },
        },
      ] as any;
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick(segmentClick);
      await api.openDrilldown(0);

      expect(open).toHaveBeenCalledWith(
        "https://example.com/?e=gpu0&v=thermal&gpu=0&from=1000&to=61000",
        "_blank",
        "noopener,noreferrer",
      );
    });

    it("opens a configured cross-link from a segment click without throwing", async () => {
      const deps = makeDeps();
      deps.panelSchema.value.type = "state-timeline";
      deps.panelSchema.value.config.drilldown = [];
      deps.panelData.value = {
        options: { xAxis: { type: "time" }, series: [{ type: "custom" }] },
      } as any;
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick(segmentClick);
      await expect(api.openDrilldown(0)).resolves.toBeUndefined();
      expect(api.drilldownArray.value[0]._isCrossLink).toBe(true);
      expect(open).toHaveBeenCalledTimes(1);
    });

    it("opens a clicked annotation range, never the segment drilldown", async () => {
      const deps = makeDeps();
      deps.panelSchema.value.type = "state-timeline";
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick({
        componentType: "markArea",
        event: { offsetX: 10, offsetY: 10 },
        data: { annotationDetails: { id: "r1", text: "Maintenance" } },
      });

      expect(deps.drilldownPopUpRef.value.style.display).not.toBe("block");
      expect(deps.selectedAnnotationData.value).toEqual({ id: "r1", text: "Maintenance" });
    });

    it.each([
      ["gpu0", "8080"],
      ["gpu1", "9090"],
    ])("fills a cross-link with the SQL row of the clicked entity %s", async (entity, port) => {
      resultSchemaMock.mockResolvedValue({
        data: {
          cross_links: {
            stream_links: [
              {
                name: "Port",
                url: "https://example.com/p/${field.__value}",
                fields: [{ name: "port", alias: "port" }],
              },
            ],
            org_links: [],
          },
        },
      });
      const deps = makeDeps();
      deps.panelSchema.value.type = "state-timeline";
      deps.panelSchema.value.config.drilldown = [];
      deps.panelSchema.value.queries[0].fields.x = [{ alias: "x_axis_1" }] as any;
      deps.panelSchema.value.queries[0].fields.breakdown = [
        { alias: "breakdown_1", args: [{ type: "field", value: { field: "gpu" } }] },
      ] as any;
      deps.data.value = [
        [
          { x_axis_1: "1970-01-01T00:00:00", breakdown_1: "gpu0", port: "7070" },
          { x_axis_1: "1970-01-01T00:00:01", breakdown_1: "gpu0", port: "8080" },
          { x_axis_1: "1970-01-01T00:00:02", breakdown_1: "gpu0", port: "1111" },
          { x_axis_1: "1970-01-01T00:00:01", breakdown_1: "gpu1", port: "9090" },
        ],
      ] as any;
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick({
        ...segmentClick,
        data: { ...segmentClick.data, name: entity, entity, labels: { gpu: entity } },
      });
      await api.openDrilldown(0);

      expect(open).toHaveBeenCalledWith(
        `https://example.com/p/${port}`,
        "_blank",
        "noopener,noreferrer",
      );
      open.mockRestore();
    });

    it("scopes an auto Logs drilldown to the entity and the segment's time range", async () => {
      const deps = makeDeps();
      deps.panelSchema.value.type = "state-timeline";
      deps.panelSchema.value.queries[0].fields.breakdown = [
        { alias: "breakdown_1", args: [{ type: "field", value: { field: "gpu" } }] },
      ] as any;
      deps.panelSchema.value.config.drilldown = [
        { name: "Logs", type: "logs", targetBlank: false, data: { logsMode: "auto" } },
      ] as any;
      deps.metadata.value.queries[0].query =
        'SELECT _timestamp AS "x_axis_1", gpu AS "breakdown_1", state AS "y_axis_1" FROM "default"';
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick(segmentClick);
      await api.openDrilldown(0);

      await vi.waitFor(() =>
        expect(deps.router.push).toHaveBeenCalledWith(
          expect.objectContaining({
            query: expect.objectContaining({
              from: "1000000",
              to: "61000000",
              query: expect.stringContaining("gpu = 'gpu0'"),
            }),
          }),
        ),
      );
    });

    it("filters a blank entity by both empty and NULL, which the timeline folds together", async () => {
      const deps = makeDeps();
      deps.panelSchema.value.type = "state-timeline";
      Object.assign(deps.panelSchema.value.queries[0].fields, {
        breakdown: [{ alias: "breakdown_1", args: [{ type: "field", value: { field: "gpu" } }] }],
      });
      Object.assign(deps.panelSchema.value.config, {
        drilldown: [{ name: "Logs", type: "logs", targetBlank: false, data: { logsMode: "auto" } }],
      });
      deps.metadata.value.queries[0].query =
        'SELECT _timestamp AS "x_axis_1", gpu AS "breakdown_1", state AS "y_axis_1" FROM "default"';
      const api = usePanelDrilldown(deps);

      await api.onChartClick({ ...segmentClick, data: { ...segmentClick.data, name: "" } });
      await api.openDrilldown(0);

      await vi.waitFor(() => expect(deps.router.push).toHaveBeenCalled());
      expect(deps.router.push.mock.calls[0][0].query.query).toContain(
        "WHERE (gpu = '' OR gpu IS NULL)",
      );
    });
  });

  describe("Go To Logs from a breakdown series", () => {
    const svcField = { alias: "breakdown_1", args: [{ type: "field", value: { field: "svc" } }] };
    const panelSql = (breakdown: string, stream = "default") =>
      `SELECT histogram(_timestamp) AS "x_axis_1", count(_timestamp) AS "y_axis_1", ${breakdown} FROM "${stream}" GROUP BY x_axis_1, breakdown_1`;
    const logsDrilldown = [
      { name: "Logs", type: "logs", targetBlank: false, data: { logsMode: "auto" } },
    ];

    const openLogs = async (
      breakdownSeries: {
        name: string;
        originalSeriesName: string;
        _queryIndex?: number;
        _panelQueryIndex?: number;
      },
      setup: (deps: ReturnType<typeof makeDeps>) => void = () => {},
    ) => {
      const deps = makeDeps();
      Object.assign(deps.panelSchema.value.queries[0].fields, { breakdown: [svcField] });
      Object.assign(deps.panelSchema.value.config, { drilldown: logsDrilldown });
      Object.assign(deps.panelData.value.options, {
        series: [{ name: "other", originalSeriesName: "other" }, breakdownSeries],
      });
      deps.metadata.value.queries[0].query = panelSql(`svc AS "breakdown_1"`);
      setup(deps);
      const api = usePanelDrilldown(deps);

      await api.onChartClick({
        componentType: "series",
        seriesIndex: 1,
        seriesName: breakdownSeries.name,
        event: { offsetX: 40, offsetY: 50 },
        value: ["x", 1],
      });
      await api.openDrilldown(0);
      await vi.waitFor(() => expect(deps.router.push).toHaveBeenCalled());
      return deps.router.push.mock.calls[0][0].query;
    };

    it.each([
      ["a named series", "alpha", "svc = 'alpha'"],
      ["the empty series", "", "svc = ''"],
      ["a series with a quote after a backslash", "a\\'b", "svc = 'a' || chr(92) || '''b'"],
      ["the NULL series", NULL_BREAKDOWN_VALUE, "svc IS NULL"],
    ])("filters on the v8 breakdown field for %s", async (_name, value, condition) => {
      const { query } = await openLogs({ name: "picked", originalSeriesName: value });
      expect(query).toBe(`b64(SELECT * FROM "default"  WHERE ${condition})`);
    });

    it.each([
      ["a histogram", `histogram(_timestamp) AS "breakdown_1"`],
      ["lower()", `lower(svc) AS "breakdown_1"`],
      ["missing from the query", `svc AS "breakdown_2"`],
    ])("adds no breakdown filter when the breakdown is %s", async (_name, breakdown) => {
      const { query } = await openLogs({ name: "picked", originalSeriesName: "alpha" }, (deps) => {
        deps.metadata.value.queries[0].query = panelSql(breakdown);
      });
      expect(query).toBe(`b64(SELECT * FROM "default" )`);
    });

    it("adds no breakdown filter for a custom SQL alias over a function", async () => {
      const { query } = await openLogs({ name: "picked", originalSeriesName: "alpha" }, (deps) => {
        Object.assign(deps.panelSchema.value.queries[0].fields, { breakdown: [{ alias: "s" }] });
        deps.metadata.value.queries[0].query =
          'SELECT lower(svc) AS s, count(*) AS c FROM "default" GROUP BY s';
      });
      expect(query).toBe(`b64(SELECT * FROM "default" )`);
    });

    it("filters a custom SQL alias over a plain column on that column", async () => {
      const { query } = await openLogs({ name: "picked", originalSeriesName: "alpha" }, (deps) => {
        Object.assign(deps.panelSchema.value.queries[0].fields, { breakdown: [{ alias: "s" }] });
        deps.metadata.value.queries[0].query =
          'SELECT svc AS s, count(*) AS c FROM "default" GROUP BY s';
      });
      expect(query).toBe(`b64(SELECT * FROM "default"  WHERE svc = 'alpha')`);
    });

    it("adds no breakdown filter for a VRL-derived breakdown field", async () => {
      const { query } = await openLogs({ name: "picked", originalSeriesName: "gold" }, (deps) => {
        Object.assign(deps.panelSchema.value.queries[0].fields, {
          breakdown: [{ alias: "vrl_tier", isDerived: true }],
        });
        deps.metadata.value.queries[0].query =
          'SELECT vrl_tier, count(*) AS c FROM "default" GROUP BY vrl_tier';
      });
      expect(query).toBe(`b64(SELECT * FROM "default" )`);
    });

    it("adds no breakdown filter for the others bucket", async () => {
      const { query } = await openLogs({
        name: "others",
        originalSeriesName: OTHERS_BREAKDOWN_VALUE,
      });
      expect(query).toBe(`b64(SELECT * FROM "default" )`);
    });

    it("filters a real value named others like any other value", async () => {
      const { query } = await openLogs({ name: "others", originalSeriesName: "others" }, (deps) => {
        Object.assign(deps.panelSchema.value.config, { top_results_others: true });
      });
      expect(query).toBe(`b64(SELECT * FROM "default"  WHERE svc = 'others')`);
    });

    const addSecondQuery = (deps: ReturnType<typeof makeDeps>, hostField: object[]) => {
      deps.panelSchema.value.queries.push({
        ...deps.panelSchema.value.queries[0],
        fields: {
          ...deps.panelSchema.value.queries[0].fields,
          stream: "hosts",
          breakdown: hostField,
        },
        query: 'select * from "hosts"',
      });
      deps.metadata.value.queries.push({
        query: panelSql(`host AS "breakdown_1"`, "hosts"),
        panelQueryIndex: 1,
      });
    };
    const hostField = { ...svcField, args: [{ type: "field", value: { field: "host" } }] };

    it("adds no breakdown filter for a series of a query without a breakdown", async () => {
      const { query, stream } = await openLogs(
        { name: "count", originalSeriesName: "", _queryIndex: 1, _panelQueryIndex: 1 },
        (deps) => addSecondQuery(deps, []),
      );
      expect(stream).toBe("hosts");
      expect(query).toBe(`b64(SELECT * FROM "hosts" )`);
    });

    it("takes the stream, query and breakdown of a second query's series from that query", async () => {
      const { query, stream } = await openLogs(
        { name: "picked", originalSeriesName: "h1", _queryIndex: 1, _panelQueryIndex: 1 },
        (deps) => addSecondQuery(deps, [hostField]),
      );
      expect(stream).toBe("hosts");
      expect(query).toBe(`b64(SELECT * FROM "hosts"  WHERE host = 'h1')`);
    });

    it("adds no breakdown filter when a series' run and query disagree", async () => {
      const { query, stream } = await openLogs(
        { name: "picked", originalSeriesName: "h1", _queryIndex: 0, _panelQueryIndex: 1 },
        (deps) => addSecondQuery(deps, [hostField]),
      );
      expect(stream).toBe("default");
      expect(query).toBe(`b64(SELECT * FROM "default" )`);
    });
  });

  describe("host map cell", () => {
    const cellClick = {
      componentType: "series",
      seriesIndex: 0,
      dataIndex: 3,
      event: { offsetX: 40, offsetY: 50 },
      value: [3],
      data: {
        name: "gpu3",
        groups: ["rack-1", "host-7"],
        cellValue: 91.5,
        labels: { gpu: "gpu3", rack: "rack-1", host: "host-7" },
      },
    };
    const hostmapDeps = () => {
      const deps = makeDeps();
      deps.panelSchema.value.type = "hostmap";
      deps.panelSchema.value.queries[0].fields.x = [{ alias: "x_axis_1", column: "gpu" }] as any;
      deps.panelSchema.value.queries[0].fields.breakdown = [
        { alias: "breakdown_1", column: "rack" },
        { alias: "breakdown_2", column: "host" },
      ] as any;
      return deps;
    };

    it("passes the cell's name, value, group and labels to a URL drilldown", async () => {
      const deps = hostmapDeps();
      deps.panelSchema.value.config.drilldown = [
        {
          name: "Open",
          type: "byUrl",
          targetBlank: true,
          data: {
            url: "https://example.com/?e=${series.__name}&v=${series.__value}&g=${series.__group}&host=${series.labels.host}",
          },
        },
      ] as any;
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick(cellClick);
      expect(deps.drilldownPopUpRef.value.style.display).toBe("block");
      await api.openDrilldown(0);

      expect(open).toHaveBeenCalledWith(
        "https://example.com/?e=gpu3&v=91.5&g=rack-1%2Fhost-7&host=host-7",
        "_blank",
        "noopener,noreferrer",
      );
      open.mockRestore();
    });

    it("opens nothing for a click on a group header", async () => {
      const deps = hostmapDeps();
      const api = usePanelDrilldown(deps as any);
      await api.onChartClick({ ...cellClick, seriesIndex: 1, data: { value: [0] } });
      expect(deps.drilldownPopUpRef.value.style.display).not.toBe("block");
    });

    it("scopes an auto Logs drilldown to the entity over the whole panel range", async () => {
      const deps = hostmapDeps();
      deps.panelSchema.value.config.drilldown = [
        { name: "Logs", type: "logs", targetBlank: false, data: { logsMode: "auto" } },
      ] as any;
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick(cellClick);
      await api.openDrilldown(0);

      await vi.waitFor(() =>
        expect(deps.router.push).toHaveBeenCalledWith(
          expect.objectContaining({
            query: expect.objectContaining({
              from: String(new Date("2026-03-18T00:00:00Z").getTime()),
              query: expect.stringContaining("gpu = 'gpu3'"),
            }),
          }),
        ),
      );
    });
  });

  it("fetches cross-links lazily on the first drilldown interaction, not on panel render", async () => {
    const deps = makeDeps();
    const api = usePanelDrilldown(deps as any);

    await nextTick();
    // Lazy: a panel render (dashboard refresh) must NOT fire result_schema.
    expect(resultSchemaMock).not.toHaveBeenCalled();

    await api.ensureDrilldownSchema();

    expect(resultSchemaMock).toHaveBeenCalledTimes(1);
    expect(api.crossLinksData.value.stream_links).toHaveLength(1);
  });

  it("resets cross-links when disabled", async () => {
    const deps = makeDeps();
    deps.store.state.zoConfig.enable_cross_linking = false;

    const api = usePanelDrilldown(deps as any);
    await nextTick();
    await api.ensureDrilldownSchema();

    expect(resultSchemaMock).not.toHaveBeenCalled();
    expect(api.crossLinksData.value).toEqual({ stream_links: [], org_links: [] });
  });

  describe("panel WHERE lookup vs cross-linking", () => {
    const schemaWithLinksAndWhere = () =>
      resultSchemaMock.mockResolvedValue({
        data: {
          where_clause: "rev = 1793591100",
          where_by_stream: { slo_slices: "rev = 1793591100" },
          cross_links: {
            stream_links: [{ name: "L", url: "https://x", fields: [{ name: "f", alias: "f" }] }],
            org_links: [],
          },
        },
      });

    const chartClick = {
      componentType: "series",
      event: { offsetX: 1, offsetY: 1 },
      dataIndex: 0,
      seriesName: "s",
      value: ["x", 1],
    };

    it("fetches the panel WHERE with cross-linking off, without asking for cross-links", async () => {
      schemaWithLinksAndWhere();
      const deps = makeDeps();
      deps.store.state.zoConfig.enable_cross_linking = false;
      const api = usePanelDrilldown(deps as any);

      await api.ensureDrilldownSchema(0, true);

      expect(resultSchemaMock).toHaveBeenCalledTimes(1);
      expect(resultSchemaMock.mock.calls[0][0].cross_linking).toBe(false);
      expect(api.panelBaseWhere.value).toBe("rev = 1793591100");
      expect(api.panelWhereByStream.value).toEqual({ slo_slices: "rev = 1793591100" });
      expect(api.crossLinksData.value).toEqual({ stream_links: [], org_links: [] });
    });

    it("makes no result_schema call on a chart click with cross-linking off", async () => {
      const deps = makeDeps();
      deps.store.state.zoConfig.enable_cross_linking = false;
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick(chartClick);

      expect(resultSchemaMock).not.toHaveBeenCalled();
    });

    it("asks for cross-links and gets the WHERE with cross-linking on", async () => {
      schemaWithLinksAndWhere();
      const deps = makeDeps();
      const api = usePanelDrilldown(deps as any);

      await api.ensureDrilldownSchema(0, true);

      expect(resultSchemaMock.mock.calls[0][0].cross_linking).toBe(true);
      expect(api.panelBaseWhere.value).toBe("rev = 1793591100");
      expect(api.crossLinksData.value.stream_links).toHaveLength(1);
    });

    it.each([
      [
        "a non-logs stream",
        (d: any) => (d.panelSchema.value.queries[0].fields.stream_type = "metrics"),
      ],
      ["a PromQL panel", (d: any) => (d.panelSchema.value.queryType = "promql")],
      [
        "an empty query",
        (d: any) => {
          d.panelSchema.value.queries[0].query = "";
          d.metadata.value.queries[0].query = "";
        },
      ],
    ])("never calls result_schema for %s, even when the WHERE is needed", async (_, setup) => {
      const deps = makeDeps();
      deps.store.state.zoConfig.enable_cross_linking = false;
      setup(deps);
      const api = usePanelDrilldown(deps as any);

      await api.ensureDrilldownSchema(0, true);

      expect(resultSchemaMock).not.toHaveBeenCalled();
      expect(api.panelBaseWhere.value).toBe("");
    });

    it("does not let a WHERE-only cached result hide cross-links once cross-linking is on", async () => {
      schemaWithLinksAndWhere();
      const deps = makeDeps();
      deps.store.state.zoConfig.enable_cross_linking = false;
      const api = usePanelDrilldown(deps as any);
      await api.ensureDrilldownSchema(0, true);
      expect(api.crossLinksData.value.stream_links).toHaveLength(0);

      deps.store.state.zoConfig.enable_cross_linking = true;
      await api.ensureDrilldownSchema();

      expect(resultSchemaMock).toHaveBeenCalledTimes(2);
      expect(resultSchemaMock.mock.calls[1][0].cross_linking).toBe(true);
      expect(api.crossLinksData.value.stream_links).toHaveLength(1);
    });
  });

  describe("cross-link drilldown", () => {
    const mockStreamLink = (url: string) =>
      resultSchemaMock.mockResolvedValue({
        data: {
          cross_links: {
            stream_links: [{ name: "Link", url, fields: [{ name: "f", alias: "f" }] }],
            org_links: [],
          },
        },
      });

    const clickAndOpenCrossLink = async () => {
      const deps = makeDeps();
      deps.panelSchema.value.config.drilldown = [];
      const api = usePanelDrilldown(deps as any);
      await api.onChartClick({
        componentType: "series",
        event: { offsetX: 1, offsetY: 1 },
        dataIndex: 0,
        seriesName: "s",
        value: ["x", 1],
      });
      await api.openDrilldown(0);
    };

    it.each([
      "javascript:alert(document.domain)",
      " JaVaScRiPt:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "${field.__value}",
    ])("never opens a stored cross-link that does not resolve to http(s): %s", async (url) => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      mockStreamLink(url);

      await clickAndOpenCrossLink();

      expect(openSpy).not.toHaveBeenCalled();
      openSpy.mockRestore();
    });

    it("opens an http(s) cross-link without handing the new tab an opener", async () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      mockStreamLink("https://jaeger.example.com/trace/${field.__value}");

      await clickAndOpenCrossLink();

      expect(openSpy).toHaveBeenCalledWith(
        "https://jaeger.example.com/trace/",
        "_blank",
        "noopener,noreferrer",
      );
      openSpy.mockRestore();
    });
  });

  // ── Table cell → Logs drilldown ──────────────────────────────────────────
  // The drillable-columns watcher parses SQL via a dynamically-imported parser.
  // Under parallel test load that import can take longer than a few microtask
  // turns, so poll the result rather than fixing a turn count (avoids flakiness).
  const flush = async (ready?: () => boolean) => {
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 2));
      if (ready?.()) return;
    }
  };

  const makeTableDeps = (query: string) => {
    const deps = makeDeps();
    deps.panelSchema.value.type = "table";
    (deps.panelSchema.value.queries[0] as any).query = query;
    (deps.metadata.value.queries[0] as any).query = query;
    return deps;
  };

  it("marks group-by dimension columns drillable and excludes aggregates", async () => {
    const deps = makeTableDeps("select service, count(*) as cnt from logs group by service");
    const api = usePanelDrilldown(deps as any);
    await flush();

    expect(api.drilldownColumnAliases.value).toContain("service");
    expect(api.drilldownColumnAliases.value).not.toContain("cnt");
    expect(api.drilldownAllColumns.value).toBe(false);
  });

  it("still resolves drillable columns when the WHERE clause is deeply nested", async () => {
    // Regression: astify() is exponential in WHERE nesting, so a builder-generated
    // predicate like this used to block the main thread for minutes on mount.
    let where = `"c0" = 'v0'`;
    for (let i = 1; i < 22; i++) where = `(${where} AND "c${i}" = 'v${i}')`;
    const deps = makeTableDeps(
      `select service, count(*) as cnt from logs where ${where} group by service`,
    );

    const started = Date.now();
    const api = usePanelDrilldown(deps as any);
    await flush(() => api.drilldownColumnAliases.value.length > 0);

    expect(api.drilldownColumnAliases.value).toContain("service");
    expect(api.drilldownColumnAliases.value).not.toContain("cnt");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("treats SELECT * / dynamic-columns tables as all-columns drillable", async () => {
    const deps = makeTableDeps("select * from logs");
    const api = usePanelDrilldown(deps as any);
    await flush();

    expect(api.drilldownAllColumns.value).toBe(true);
  });

  it("resolves each join column to its own stream (join-aware)", async () => {
    const deps = makeTableDeps(
      "select a.svc as svc, b.region as region, count(*) as cnt " +
        "from stream_a a join stream_b b on a.id = b.id group by svc, region",
    );
    const api = usePanelDrilldown(deps as any);
    await flush();

    // Both dimension columns drillable; the aggregate excluded.
    expect(api.drilldownColumnAliases.value).toEqual(expect.arrayContaining(["svc", "region"]));
    expect(api.drilldownColumnAliases.value).not.toContain("cnt");

    // Each column resolves to the stream its alias points at, and is flagged as a join.
    const svc = api.getCellDrilldownField(0, "svc");
    const region = api.getCellDrilldownField(0, "region");
    expect(svc.streamName).toBe("stream_a");
    expect(region.streamName).toBe("stream_b");
    expect(svc.isJoin).toBe(true);
  });

  it("captures the backend per-stream WHERE from result_schema into panelWhereByStream", async () => {
    resultSchemaMock.mockResolvedValue({
      data: {
        where_by_stream: { stream_a: "env = 'prod'", stream_b: "tier = 'gold'" },
        cross_links: { stream_links: [], org_links: [] },
      },
    });
    const deps = makeDeps();
    const api = usePanelDrilldown(deps as any);
    await api.ensureDrilldownSchema();

    expect(api.panelWhereByStream.value).toEqual({
      stream_a: "env = 'prod'",
      stream_b: "tier = 'gold'",
    });
  });

  it("captures the backend-parsed WHERE from result_schema into panelBaseWhere", async () => {
    resultSchemaMock.mockResolvedValue({
      data: {
        where_clause: "level = 'error'",
        cross_links: { stream_links: [], org_links: [] },
      },
    });
    const deps = makeDeps();
    const api = usePanelDrilldown(deps as any);
    await api.ensureDrilldownSchema();

    expect(api.panelBaseWhere.value).toBe("level = 'error'");
  });

  it("fetches per clicked query index for multi-query panels (2nd-query cell fires result_schema)", async () => {
    // result_schema returns a WHERE keyed off the SQL it was sent, so we can tell the two apart.
    resultSchemaMock.mockImplementation((payload: any) => {
      const sql = payload?.query?.query?.sql ?? "";
      return Promise.resolve({
        data: {
          where_clause: sql.includes("stream_b") ? "region = 'us'" : "level = 'error'",
          cross_links: { stream_links: [], org_links: [] },
        },
      });
    });

    const deps = makeDeps();
    deps.panelSchema.value.queries = [
      { fields: { stream: "stream_a", stream_type: "logs" }, query: "select * from stream_a" },
      { fields: { stream: "stream_b", stream_type: "logs" }, query: "select * from stream_b" },
    ] as any;
    deps.metadata.value.queries = [
      { query: "select * from stream_a where level = 'error'" },
      { query: "select * from stream_b where region = 'us'" },
    ] as any;

    const api = usePanelDrilldown(deps as any);

    // Click a query-0 cell.
    await api.ensureDrilldownSchema(0);
    expect(api.panelBaseWhere.value).toBe("level = 'error'");

    // Click a query-1 cell — must fire a fresh result_schema for query 1, not reuse query 0's cache.
    await api.ensureDrilldownSchema(1);
    expect(resultSchemaMock).toHaveBeenCalledTimes(2);
    expect(api.panelBaseWhere.value).toBe("region = 'us'");
    // The query-1 request carried query 1's SQL.
    const secondCallSql = resultSchemaMock.mock.calls[1][0]?.query?.query?.sql ?? "";
    expect(secondCallSql).toContain("stream_b");

    // Re-clicking query 0 hits the cache (no third call).
    await api.ensureDrilldownSchema(0);
    expect(resultSchemaMock).toHaveBeenCalledTimes(2);
    expect(api.panelBaseWhere.value).toBe("level = 'error'");
  });

  describe("table row drilldown", () => {
    const clickTableRow = async (
      deps: any,
      row: any,
      index: number,
      url = "https://example.com/?job=${row.field.job}&i=${row.index}",
    ) => {
      deps.panelSchema.value.type = "table";
      deps.panelSchema.value.config.drilldown = [
        {
          name: "Row",
          type: "byUrl",
          targetBlank: true,
          data: { url },
        },
      ];
      const api = usePanelDrilldown(deps as any);
      const target = { getBoundingClientRect: () => ({ left: 0, top: 0 }) };
      await api.onChartClick({ offsetX: 1, offsetY: 1, target }, row, index);
      await api.openDrilldown(0);
    };

    it("fills row.field from the clicked PromQL row's labels, without the legend marker", async () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const deps = makeDeps();
      deps.panelSchema.value.queryType = "promql";

      await clickTableRow(deps, { job: "api", value: 3, __legend__: "{job=api}" }, 2);

      expect(openSpy).toHaveBeenCalledWith(
        "https://example.com/?job=api&i=2",
        "_blank",
        "noopener,noreferrer",
      );
      openSpy.mockRestore();
    });

    it("fills a PromQL label named id, as cAdvisor container metrics have", async () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const deps = makeDeps();
      deps.panelSchema.value.queryType = "promql";

      await clickTableRow(
        deps,
        { id: "/kubepods/pod11", job: "api", value: 3, __legend__: "{job=api}" },
        3,
        "https://example.com/?id=${row.field.id}&job=${row.field.job}",
      );

      const opened = String(openSpy.mock.calls[0]?.[0]);
      expect(opened).toContain("job=api");
      expect(decodeURIComponent(opened)).toContain("id=/kubepods/pod11");
      expect(opened).not.toContain("${row.field.id}");
      openSpy.mockRestore();
    });

    it("keeps reading SQL rows through the query fields", async () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const deps = makeDeps();
      deps.panelSchema.value.queries[0].fields.x = [{ alias: "job", label: "Job" }] as any;

      await clickTableRow(deps, { job: "web", other: "x" }, 0);

      expect(openSpy).toHaveBeenCalledWith(
        "https://example.com/?job=web&i=0",
        "_blank",
        "noopener,noreferrer",
      );
      openSpy.mockRestore();
    });
  });

  it("hands a metric cell's own name and raw value to a URL drilldown", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const deps = makeDeps();
    deps.panelSchema.value.type = "metric";
    deps.panelSchema.value.config.drilldown = [
      {
        name: "Link",
        type: "byUrl",
        targetBlank: true,
        data: { url: "https://example.com/?n=${series.__name}&v=${series.__value}" },
      } as any,
    ];
    deps.panelData.value.options.series = [
      { _metricName: "api", _metricRaw: "12.5" },
      { _metricName: "web", _metricRaw: 7 },
    ] as any;
    const api = usePanelDrilldown(deps as any);

    await api.onChartClick({
      componentType: "series",
      seriesIndex: 1,
      event: { offsetX: 1, offsetY: 1 },
      value: [],
    });
    await api.openDrilldown(0);

    expect(openSpy).toHaveBeenCalledWith(
      "https://example.com/?n=web&v=7",
      "_blank",
      "noopener,noreferrer",
    );
    openSpy.mockRestore();
  });

  describe("treemap tile drilldowns", () => {
    const treemapDeps = (drilldown: Record<string, unknown>) => {
      const deps = makeDeps();
      deps.panelSchema.value.type = "treemap";
      Object.assign(deps.panelSchema.value.config, { drilldown: [drilldown] });
      return {
        ...deps,
        panelData: { value: { options: { xAxis: [{ data: [] }], series: [{ type: "treemap" }] } } },
      };
    };
    const emptyTile = {
      componentType: "series",
      seriesIndex: 0,
      name: "(empty)",
      value: 4,
      data: {
        name: "(empty)",
        rawName: "",
        value: 4,
        path: ["us east", "a/b", "(empty)"],
        rawPath: ["us east", "a/b", ""],
      },
      event: { offsetX: 1, offsetY: 1 },
    };
    const nullTile = {
      componentType: "series",
      seriesIndex: 0,
      name: "(null)",
      value: 2,
      data: { name: "(null)", rawName: null, value: 2, path: ["(null)"], rawPath: [null] },
      event: { offsetX: 1, offsetY: 1 },
    };

    it("hands a URL drilldown the blank behind an empty tile and its path encoded per segment", async () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const api = usePanelDrilldown(
        treemapDeps({
          name: "Link",
          type: "byUrl",
          targetBlank: true,
          data: { url: "https://example.com/?n=${series.__name}&p=${series.__path}" },
        }),
      );

      await api.onChartClick(emptyTile);
      await api.openDrilldown(0);

      expect(openSpy).toHaveBeenCalledWith(
        "https://example.com/?n=&p=us%20east/a%2Fb/",
        "_blank",
        "noopener,noreferrer",
      );
      openSpy.mockRestore();
    });

    it("hands a dashboard drilldown the raw tile path", async () => {
      commonsMock.getFoldersList.mockResolvedValue(undefined);
      commonsMock.getAllDashboardsByFolderId.mockResolvedValue([
        { title: "Target", dashboardId: "d-1" },
      ]);
      commonsMock.getDashboard.mockResolvedValue({
        dashboardId: "d-1",
        tabs: [{ name: "Main", tabId: "t-1" }],
      });
      const deps = treemapDeps({
        name: "Dash",
        type: "byDashboard",
        targetBlank: false,
        data: {
          folder: "default",
          dashboard: "Target",
          tab: "Main",
          passAllVariables: false,
          variables: [{ name: "p", value: "${series.__path}" }],
        },
      });
      Object.assign(deps.store.state, {
        organizationData: { folders: [{ name: "default", folderId: "f-1" }] },
      });
      const api = usePanelDrilldown(deps);

      await api.onChartClick(emptyTile);
      await api.openDrilldown(0);

      expect(deps.router.push).toHaveBeenCalledWith({
        path: "/dashboards/view",
        query: expect.objectContaining({ "var-p": "us east/a/b/" }),
      });
    });

    it.each([
      ["path", "${series.__path}", emptyTile, "'us east/a/b/'"],
      ["axis value of a null tile", "${series.__axisValue}", nullTile, "''"],
    ])("hands a logs drilldown the raw %s", async (_label, placeholder, tile, expected) => {
      const deps = treemapDeps({
        name: "Logs",
        type: "logs",
        targetBlank: false,
        data: { logsMode: "custom", logsQuery: `SELECT * FROM "default" WHERE p = ${placeholder}` },
      });
      const api = usePanelDrilldown(deps);

      await api.onChartClick(tile);
      await api.openDrilldown(0);

      await vi.waitFor(() =>
        expect(deps.router.push).toHaveBeenCalledWith(
          expect.objectContaining({
            query: expect.objectContaining({
              query: `b64(SELECT * FROM "default" WHERE p = ${expected})`,
            }),
          }),
        ),
      );
    });

    it.each([
      ["empty", emptyTile, "2"],
      ["null", nullTile, "3"],
    ])("opens a cross-link with the row behind the %s tile", async (_label, tile, expected) => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      resultSchemaMock.mockResolvedValue({
        data: {
          cross_links: {
            stream_links: [
              {
                name: "Link",
                url: "https://x.example/${field.__value}",
                fields: [{ name: "f", alias: "f" }],
              },
            ],
            org_links: [],
          },
        },
      });
      const deps = treemapDeps({
        name: "None",
        type: "byUrl",
        data: { url: "https://example.com" },
      });
      deps.panelSchema.value.config.drilldown = [];
      Object.assign(deps.panelSchema.value.queries[0].fields, { x: [{ alias: "x" }] });
      Object.assign(deps.data, {
        value: [
          {
            result: [
              { x: "a", f: "1" },
              { x: "", f: "2" },
              { x: null, f: "3" },
            ],
          },
        ],
      });
      const api = usePanelDrilldown(deps);

      await api.onChartClick(tile);
      await api.openDrilldown(0);

      expect(openSpy).toHaveBeenCalledWith(
        `https://x.example/${expected}`,
        "_blank",
        "noopener,noreferrer",
      );
      openSpy.mockRestore();
    });
  });

  describe("sankey return nodes", () => {
    const sankeyDeps = (drilldown: any) => {
      const deps = makeDeps();
      deps.panelSchema.value.type = "sankey";
      deps.panelSchema.value.config.drilldown = [drilldown];
      return deps;
    };
    const returnEdge = {
      componentType: "series",
      componentSubType: "sankey",
      dataType: "edge",
      event: { offsetX: 40, offsetY: 50 },
      data: {
        source: "B",
        target: "\u0000\u21a9A",
        rawSource: "B",
        rawTarget: "A",
        value: 4,
      },
    };
    const returnNode = {
      componentType: "series",
      componentSubType: "sankey",
      dataType: "node",
      event: { offsetX: 40, offsetY: 50 },
      name: "\u0000\u21a9A",
      value: 4,
      data: { name: "\u0000\u21a9A", rawName: "A", isReturn: true },
    };

    it("passes the real names of a return link to a URL drilldown", async () => {
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      const deps = sankeyDeps({
        name: "Edge",
        type: "byUrl",
        data: { url: "https://example.com/?s=${edge.__source}&t=${edge.__target}" },
      });
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick(returnEdge);
      await api.openDrilldown(0);

      expect(open).toHaveBeenCalledWith(
        "https://example.com/?s=B&t=A",
        expect.anything(),
        expect.anything(),
      );
      open.mockRestore();
    });

    it("passes the real name of a return node to a custom logs drilldown", async () => {
      const deps = sankeyDeps({
        name: "Logs",
        type: "logs",
        targetBlank: false,
        data: {
          logsMode: "custom",
          logsQuery: `SELECT * FROM "default" WHERE svc = \${node.__name}`,
        },
      });
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick(returnNode);
      await api.openDrilldown(0);

      await vi.waitFor(() =>
        expect(deps.router.push).toHaveBeenCalledWith(
          expect.objectContaining({
            query: expect.objectContaining({
              query: `b64(SELECT * FROM "default" WHERE svc = 'A')`,
            }),
          }),
        ),
      );
    });
  });

  describe("dashboard drilldown that passes all variables", () => {
    const dashboardDrilldown = (targetBlank: boolean) => {
      const deps = makeDeps();
      deps.panelSchema.value.config.drilldown = [
        {
          name: "Dash",
          type: "byDashboard",
          targetBlank,
          data: {
            folder: "default",
            dashboard: "Target",
            tab: "Main",
            passAllVariables: true,
            variables: [],
          },
        } as any,
      ];
      // A View Panel opened by a link keeps that panel's id in the view URL.
      deps.route.query = {
        dashboard: "d-source",
        folder: "f-1",
        tab: "t-0",
        period: "1h",
        "var-env": "prod",
        panelId: "p-source",
      } as any;
      Object.assign(deps.store.state, {
        organizationData: { folders: [{ name: "default", folderId: "f-1" }] },
      });
      commonsMock.getFoldersList.mockResolvedValue(undefined);
      commonsMock.getAllDashboardsByFolderId.mockResolvedValue([
        { title: "Target", dashboardId: "d-1" },
      ]);
      commonsMock.getDashboard.mockResolvedValue({
        dashboardId: "d-1",
        tabs: [{ name: "Main", tabId: "t-1" }],
      });
      return deps;
    };
    const clickAndDrill = async (deps: ReturnType<typeof makeDeps>) => {
      const api = usePanelDrilldown(deps as any);
      await api.onChartClick({
        componentType: "series",
        event: { offsetX: 40, offsetY: 50 },
        dataIndex: 0,
        seriesName: "series-a",
        value: ["x", 1],
      });
      await api.openDrilldown(0);
    };

    it("opens the new tab with the variables but not the source View Panel's panelId", async () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const deps = dashboardDrilldown(true);

      await clickAndDrill(deps);

      expect(openSpy).toHaveBeenCalledTimes(1);
      const url = new URL(String(openSpy.mock.calls[0][0]));
      expect(Object.fromEntries(url.searchParams)).toMatchObject({
        dashboard: "d-1",
        folder: "f-1",
        tab: "t-1",
        period: "1h",
        "var-env": "prod",
      });
      expect(url.searchParams.has("panelId")).toBe(false);
      openSpy.mockRestore();
    });

    it("opens the new tab with each value of a multi-select variable under its own key", async () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const deps = dashboardDrilldown(true);
      Object.assign(deps.route.query, { "var-host": ["web-1", "web-2"] });

      await clickAndDrill(deps);

      const url = new URL(String(openSpy.mock.calls[0][0]));
      expect(url.searchParams.getAll("var-host")).toEqual(["web-1", "web-2"]);
      openSpy.mockRestore();
    });

    it("navigates in place with the variables but not the source View Panel's panelId", async () => {
      const deps = dashboardDrilldown(false);

      await clickAndDrill(deps);

      expect(deps.router.push).toHaveBeenCalledTimes(1);
      const { path, query } = deps.router.push.mock.calls[0][0];
      expect(path).toBe("/dashboards/view");
      expect(query).toMatchObject({
        dashboard: "d-1",
        folder: "f-1",
        tab: "t-1",
        period: "1h",
        "var-env": "prod",
      });
      expect(query).not.toHaveProperty("panelId");
    });
  });

  describe("metric panel and URL drilldown encoding (#18685)", () => {
    const metricDeps = (
      url: string,
      series: Record<string, unknown>[],
      queries: string[] = ["up"],
    ) => {
      const deps = makeDeps();
      deps.panelSchema.value.type = "metric";
      deps.panelSchema.value.queryType = "promql";
      deps.panelSchema.value.queries = queries.map((query) => ({ query, fields: {} }));
      deps.panelSchema.value.config.drilldown = [{ name: "Go", type: "byUrl", data: { url } }];
      deps.metadata.value.queries = queries.map((query, panelQueryIndex) => ({
        query,
        panelQueryIndex,
      }));
      deps.panelData.value.options.series = series;
      return deps;
    };

    it("URL-encodes spaces, quotes, and braces in a series name", async () => {
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      const deps = metricDeps("https://example.com/about?n=${series.__name}&v=${series.__value}", [
        { _metricName: '{a="x", b="y"}', _metricRaw: "31" },
      ]);
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick({ seriesIndex: 0, event: { offsetX: 10, offsetY: 10 } });
      await api.openDrilldown(0);

      expect(open).toHaveBeenCalledWith(
        "https://example.com/about?n=%7Ba%3D%22x%22%2C%20b%3D%22y%22%7D&v=31",
        "_self",
        "noopener,noreferrer",
      );
      open.mockRestore();
    });

    it("URL-encodes & and = in a series name so parameters cannot be injected", async () => {
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      const deps = metricDeps("https://example.com/about?n=${series.__name}&v=${series.__value}", [
        { _metricName: "R&v=999", _metricRaw: "31" },
      ]);
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick({ seriesIndex: 0, event: { offsetX: 10, offsetY: 10 } });
      await api.openDrilldown(0);

      expect(open).toHaveBeenCalledWith(
        "https://example.com/about?n=R%26v%3D999&v=31",
        "_self",
        "noopener,noreferrer",
      );
      open.mockRestore();
    });

    it("keeps a variable holding a whole URL unencoded", async () => {
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      const deps = metricDeps("${target}?n=${series.__name}", [
        { _metricName: "api server", _metricRaw: "1" },
      ]);
      deps.variablesData.value.values = [
        { name: "target", type: "custom", value: "https://other.example/page" },
      ];
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick({ seriesIndex: 0, event: { offsetX: 10, offsetY: 10 } });
      await api.openDrilldown(0);

      expect(open).toHaveBeenCalledWith(
        "https://other.example/page?n=api%20server",
        "_self",
        "noopener,noreferrer",
      );
      open.mockRestore();
    });

    it("shows an error notification when the resolved URL is refused", async () => {
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      const deps = metricDeps("${target}", [{ _metricName: "api", _metricRaw: "1" }]);
      deps.variablesData.value.values = [
        { name: "target", type: "custom", value: "javascript:alert(1)" },
      ];
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick({ seriesIndex: 0, event: { offsetX: 10, offsetY: 10 } });
      await api.openDrilldown(0);

      expect(open).not.toHaveBeenCalled();
      expect(deps.showErrorNotification).toHaveBeenCalledWith(gt("dashboard.invalidUrl"));
      open.mockRestore();
    });

    it("passes the clicked cell's own query text for a multi-query panel", async () => {
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      const q1 = "label_replace(up, 'server', 'a', '', '')";
      const q2 = "sum by (server) (traces_service_graph_request_server_seconds_count)";
      const deps = metricDeps(
        "https://example.com/about?q=${query_encoded}&n=${series.__name}&raw=${query}",
        [
          { _metricName: "first", _metricRaw: "1", _queryIndex: 0, _panelQueryIndex: 0 },
          { _metricName: "auth-service", _metricRaw: "2", _queryIndex: 1, _panelQueryIndex: 1 },
        ],
        [q1, q2],
      );
      const api = usePanelDrilldown(deps as any);

      await api.onChartClick({ seriesIndex: 1, event: { offsetX: 10, offsetY: 10 } });
      await api.openDrilldown(0);

      expect(open).toHaveBeenCalledTimes(1);
      const opened = new URL(String(open.mock.calls[0][0]));
      expect(opened.searchParams.get("n")).toBe("auth-service");
      expect(opened.searchParams.get("raw")).toBe(q2);
      expect(opened.searchParams.get("q")).toBe(b64EncodeUnicode(q2));
      open.mockRestore();
    });
  });
});
