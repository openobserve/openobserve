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
import {
  isUnsupportedPanelChoice,
  keepLoadedPanelChoices,
  panelAxisLabels,
  panelConfigRangeError,
  unsupportedChoiceEdits,
  validateConditions,
  validateDashboardJson,
  validateImportedDashboardJson,
  validatePanel,
  validateSQLPanelFields,
} from "@/utils/dashboard/panelValidation";
import { gt, type I18nKey } from "@/types/i18n";
import { MAX_ANNOTATION_SOURCES } from "@/utils/dashboard/annotationSources";

vi.mock("@/utils/dashboard/convertDashboardSchemaVersion", () => ({
  CURRENT_DASHBOARD_SCHEMA_VERSION: "v3",
}));

vi.mock("@/components/dashboards/addPanel/dynamicFunction/functionValidation.json", () => ({
  default: [],
}));

describe("panelValidation", () => {
  describe("validateDashboardJson", () => {
    const validDashboard = {
      dashboardId: "dash-001",
      title: "Test Dashboard",
      version: "v3",
      tabs: [
        {
          tabId: "tab-001",
          name: "Tab 1",
          panels: [
            {
              id: "panel-001",
              type: "bar",
              title: "Test Panel",
              layout: { i: "panel-001", x: 0, y: 0, w: 12, h: 6 },
            },
          ],
        },
      ],
    };

    it("returns no errors for valid dashboard", () => {
      const errors = validateDashboardJson(gt, validDashboard);
      expect(errors).toEqual([]);
    });

    it("accepts a numeric layout.i of 0", () => {
      const tabs = [
        {
          ...validDashboard.tabs[0],
          panels: [
            { ...validDashboard.tabs[0].panels[0], layout: { i: 0, x: 0, y: 0, w: 12, h: 6 } },
          ],
        },
      ];
      const errors = validateDashboardJson(gt, { ...validDashboard, tabs });
      expect(errors).toEqual([]);
    });

    it("accepts valid annotationSources and reports broken ones", () => {
      const source = {
        id: "s1",
        name: "Deploys",
        enabled: true,
        mode: "builder",
        streamType: "logs",
        stream: "k8s_events",
        title: "{service}",
      };
      expect(validateDashboardJson(gt, { ...validDashboard, annotationSources: [source] })).toEqual(
        [],
      );
      expect(
        validateDashboardJson(gt, {
          ...validDashboard,
          annotationSources: [{ ...source, mode: "sql", query: "" }],
        }),
      ).toEqual(["Annotation source 1: Enter a query"]);
      expect(validateDashboardJson(gt, { ...validDashboard, annotationSources: "x" })).toEqual([
        "annotationSources must be an array",
      ]);
    });

    it("rejects annotationSources over the cap and a duplicate id", () => {
      const source = {
        id: "s1",
        name: "Deploys",
        enabled: true,
        mode: "builder",
        streamType: "logs",
        stream: "k8s_events",
        title: "{service}",
      };
      const atCap = Array.from({ length: MAX_ANNOTATION_SOURCES }, (_, i) => ({
        ...source,
        id: `s${i}`,
        name: `Source ${i}`,
      }));
      expect(validateDashboardJson(gt, { ...validDashboard, annotationSources: atCap })).toEqual(
        [],
      );

      const overCap = [...atCap, { ...source, id: "over", name: "Over" }];
      expect(validateDashboardJson(gt, { ...validDashboard, annotationSources: overCap })).toEqual([
        `A dashboard can have at most ${MAX_ANNOTATION_SOURCES} annotation sources.`,
      ]);

      expect(
        validateDashboardJson(gt, {
          ...validDashboard,
          annotationSources: [source, { ...source, name: "Deploys again" }],
        }),
      ).toEqual(["Annotation source 2: ID s1 is used more than once"]);
    });

    it("returns error for null dashboard", () => {
      const errors = validateDashboardJson(gt, null);
      expect(errors).toContain("Dashboard JSON is empty or invalid");
    });

    it("returns error for undefined dashboard", () => {
      const errors = validateDashboardJson(gt, undefined);
      expect(errors).toContain("Dashboard JSON is empty or invalid");
    });

    it("returns error for missing dashboardId", () => {
      const errors = validateDashboardJson(gt, { ...validDashboard, dashboardId: undefined });
      expect(errors).toContain("Dashboard ID is required");
    });

    it("returns error for missing title", () => {
      const errors = validateDashboardJson(gt, { ...validDashboard, title: undefined });
      expect(errors).toContain("Dashboard title is required");
    });

    it("returns error for missing version", () => {
      const errors = validateDashboardJson(gt, { ...validDashboard, version: undefined });
      expect(errors).toContain("Dashboard version is required");
    });

    it("returns error for wrong version", () => {
      const errors = validateDashboardJson(gt, { ...validDashboard, version: "v1" });
      expect(errors.some((e) => e.includes("v3"))).toBe(true);
    });

    it("returns error for missing tabs", () => {
      const errors = validateDashboardJson(gt, { ...validDashboard, tabs: undefined });
      expect(errors).toContain("Dashboard must have at least one tab");
    });

    it("returns error for empty tabs array", () => {
      const errors = validateDashboardJson(gt, { ...validDashboard, tabs: [] });
      expect(errors).toContain("Dashboard must have at least one tab");
    });

    it("returns error for tab missing tabId", () => {
      const dashboard = {
        ...validDashboard,
        tabs: [{ name: "Tab 1", panels: [] }],
      };
      const errors = validateDashboardJson(gt, dashboard);
      expect(errors).toContain("Each tab must have a tabId");
    });

    it("returns error for tab missing name", () => {
      const dashboard = {
        ...validDashboard,
        tabs: [{ tabId: "tab-001", panels: [] }],
      };
      const errors = validateDashboardJson(gt, dashboard);
      expect(errors.some((e) => e.includes("must have a name"))).toBe(true);
    });

    it("returns error for duplicate tab IDs", () => {
      const dashboard = {
        ...validDashboard,
        tabs: [
          { tabId: "tab-001", name: "Tab 1", panels: [] },
          { tabId: "tab-001", name: "Tab 2", panels: [] },
        ],
      };
      const errors = validateDashboardJson(gt, dashboard);
      expect(errors.some((e) => e.includes("Duplicate tab ID"))).toBe(true);
    });

    it("returns error for panel missing ID", () => {
      const dashboard = {
        ...validDashboard,
        tabs: [
          {
            tabId: "tab-001",
            name: "Tab 1",
            panels: [{ layout: { i: "panel-001" } }], // no id
          },
        ],
      };
      const errors = validateDashboardJson(gt, dashboard);
      expect(errors.some((e) => e.includes("missing an ID"))).toBe(true);
    });

    it("returns error for duplicate panel IDs", () => {
      const dashboard = {
        ...validDashboard,
        tabs: [
          {
            tabId: "tab-001",
            name: "Tab 1",
            panels: [
              { id: "panel-001", layout: { i: "panel-001" } },
              { id: "panel-001", layout: { i: "panel-001" } },
            ],
          },
        ],
      };
      const errors = validateDashboardJson(gt, dashboard);
      expect(errors.some((e) => e.includes("Duplicate panel ID"))).toBe(true);
    });

    it("can return multiple errors", () => {
      const errors = validateDashboardJson(gt, {
        version: "v3",
        tabs: [{ tabId: "t1", name: "T", panels: [] }],
        // no dashboardId, no title
      });
      expect(errors.length).toBeGreaterThan(1);
    });

    it("returns error when tab panels is not an array", () => {
      const dashboard = {
        ...validDashboard,
        tabs: [{ tabId: "tab-001", name: "Tab 1", panels: null }],
      };
      const errors = validateDashboardJson(gt, dashboard);
      expect(errors.some((e) => e.includes("must have a panels array"))).toBe(true);
    });
  });

  /**
   * openobserve#2188 — a gauge panel whose fields are wrong shows a validation
   * message instead of a chart. `panelValidation.ts` has a `case "gauge"` branch
   * for exactly that, and before this block the whole suite had NO gauge case:
   * deleting either rule left every test green. The rules are asymmetric and easy
   * to get backwards — a gauge needs EXACTLY one value field, but zero OR one
   * label field — so each edge is pinned here rather than just the happy path.
   */
  describe("validateSQLPanelFields — gauge field rules", () => {
    const panel = (fields: any) => ({
      type: "gauge",
      queryType: "sql",
      queries: [{ customQuery: false, fields }],
    });
    const errorsFor = (fields: any, pageKey?: string) => {
      const errors: string[] = [];
      validateSQLPanelFields(gt, panel(fields), 0, "X", "Y", errors, true, pageKey);
      return errors;
    };
    // `type: "raw"` short-circuits the per-field aggregation-function check, which
    // this file mocks `functionValidation.json` to an empty list for — without it every
    // field would fail that check and drown out the gauge rules under test.
    const field = (alias: string) => ({
      alias,
      column: alias,
      label: alias,
      type: "raw",
      rawQuery: `count(${alias})`,
    });

    it("accepts exactly one value field and one label field", () => {
      expect(errorsFor({ x: [field("service")], y: [field("count")] })).toEqual([]);
    });

    it("accepts exactly one value field and no label field", () => {
      expect(errorsFor({ x: [], y: [field("count")] })).toEqual([]);
    });

    it("rejects a gauge with no value field", () => {
      const errors = errorsFor({ x: [field("service")], y: [] });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/value field/i);
    });

    it("rejects a gauge with more than one value field", () => {
      const errors = errorsFor({ x: [field("service")], y: [field("count"), field("total")] });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/value field/i);
    });

    it("rejects a gauge with more than one label field", () => {
      const errors = errorsFor({ x: [field("service"), field("pod")], y: [field("count")] });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/label field/i);
    });

    it("reports both rules when the value and label counts are each wrong", () => {
      const errors = errorsFor({ x: [field("service"), field("pod")], y: [] });
      expect(errors).toHaveLength(2);
    });

    it("uses the logs-page wording when validating from the logs page", () => {
      const errors = errorsFor({ x: [field("service")], y: [] }, "logs");
      expect(errors).toHaveLength(1);
      // The logs page has no X/Y axis vocabulary, so it must not borrow the
      // dashboard wording that names those axes.
      expect(errors[0]).not.toMatch(/gauge chart/i);
    });

    it("leaves a saved custom query panel to draw when the renderer names no page", () => {
      const errors: string[] = [];
      validateSQLPanelFields(
        gt,
        {
          type: "gauge",
          queryType: "sql",
          queries: [{ customQuery: true, fields: { x: [], y: [field("count"), field("total")] } }],
        },
        0,
        "X",
        "Y",
        errors,
      );
      expect(errors).toEqual([]);
    });
  });
});

describe("validateSQLPanelFields — host map field rules", () => {
  const field = (alias: string) => ({
    alias,
    column: alias,
    label: alias,
    type: "raw",
    rawQuery: `max(${alias})`,
  });
  const errorsFor = (fields: any) => {
    const errors: string[] = [];
    validateSQLPanelFields(
      gt,
      { type: "hostmap", queryType: "sql", queries: [{ customQuery: false, fields }] },
      0,
      "Entity",
      "Value",
      errors,
      true,
    );
    return errors;
  };

  it("accepts one entity, one value and up to two group fields", () => {
    expect(
      errorsFor({
        x: [field("gpu")],
        y: [field("temp")],
        breakdown: [field("rack"), field("host")],
      }),
    ).toEqual([]);
  });

  it("needs exactly one entity and one value", () => {
    expect(errorsFor({ x: [], y: [field("temp")], breakdown: [] })).toHaveLength(1);
    expect(errorsFor({ x: [field("gpu")], y: [], breakdown: [] })).toHaveLength(1);
  });

  it("rejects a third group level", () => {
    const errors = errorsFor({
      x: [field("gpu")],
      y: [field("temp")],
      breakdown: [field("dc"), field("rack"), field("host")],
    });
    expect(errors).toEqual(["Host map can group by at most 2 fields"]);
  });
});

describe("validatePanel on a host map", () => {
  const field = (alias: string) => ({
    alias,
    column: alias,
    label: alias,
    type: "raw",
    rawQuery: alias,
  });
  const run = (fields: Record<string, ReturnType<typeof field>[]>, customQuery: boolean) => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type: "hostmap",
          queryType: "sql",
          config: {},
          queries: [
            {
              customQuery,
              query: "SELECT 1",
              fields: { x: [], y: [], breakdown: [], z: [], ...fields },
            },
          ],
        },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      true,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };

  it.each([false, true])("asks for the Entity by name (custom query: %s)", (customQuery) => {
    expect(run({ y: [field("y_axis_1")] }, customQuery)).toEqual(["Add one field for the Entity"]);
  });

  it("asks for the Value by name", () => {
    expect(run({ x: [field("x_axis_1")] }, true)).toEqual(["Add one field for the Value"]);
  });

  it("accepts a custom query with an entity, a value and two groups", () => {
    expect(
      run(
        {
          x: [field("x_axis_1")],
          y: [field("y_axis_1")],
          breakdown: [field("breakdown_1"), field("breakdown_2")],
        },
        true,
      ),
    ).toEqual([]);
  });

  it.each([
    ["hostmap", "Entity", "Value"],
    ["table", "First Column", "Other Columns"],
    ["h-bar", "Y-Axis", "X-Axis"],
    ["line", "X-Axis", "Y-Axis"],
  ])("names the %s field slots as the editor does", (chartType, x, y) => {
    expect(panelAxisLabels(gt, chartType)).toEqual({ x, y });
  });

  it("still skips field mapping for other custom query charts when the renderer names no page", () => {
    const errors: string[] = [];
    validateSQLPanelFields(
      gt,
      {
        type: "bar",
        queryType: "sql",
        queries: [{ customQuery: true, fields: { x: [], y: [{ alias: "edits", type: "raw" }] } }],
      },
      0,
      "X",
      "Y",
      errors,
      true,
    );
    expect(errors).toEqual([]);
  });
});

describe("validateSQLPanelFields — custom query axes in the panel editor", () => {
  const errorsFor = (panel: any, pageKey: string = "dashboard") => {
    const errors: string[] = [];
    const { x, y } = panelAxisLabels(gt, panel.type);
    validateSQLPanelFields(gt, { queryType: "sql", ...panel }, 0, x, y, errors, true, pageKey);
    return errors;
  };
  const custom = (fields: any) => [{ customQuery: true, query: "SELECT 1", fields }];

  it("names the axes a bar chart still needs", () => {
    const errors = errorsFor({ type: "bar", queries: custom({ x: [], y: [], breakdown: [] }) });
    expect(errors).toHaveLength(2);
    expect(errors.join(" ")).toMatch(/X-Axis/);
    expect(errors.join(" ")).toMatch(/Y-Axis/);
  });

  it("flags a custom query whose fields object is missing", () => {
    expect(errorsFor({ type: "line", queries: custom(undefined) })).toHaveLength(2);
  });

  it("asks a table for a field on either column slot", () => {
    expect(errorsFor({ type: "table", queries: custom({ x: [], y: [] }) })).toHaveLength(1);
  });

  it("lets a dynamic-columns table run with nothing mapped", () => {
    expect(
      errorsFor({
        type: "table",
        config: { table_dynamic_columns: true },
        queries: custom({ x: [], y: [] }),
      }),
    ).toEqual([]);
  });

  it("asks a sankey for its source, target and value", () => {
    expect(errorsFor({ type: "sankey", queries: custom({}) })).toHaveLength(3);
  });

  it("leaves field-free charts alone", () => {
    expect(errorsFor({ type: "markdown", queries: custom({ x: [], y: [] }) })).toEqual([]);
    expect(errorsFor({ type: "custom_chart", queries: custom({ x: [], y: [] }) })).toEqual([]);
  });

  it("leaves the logs page alone, which maps fields itself", () => {
    expect(errorsFor({ type: "bar", queries: custom({ x: [], y: [] }) }, "logs")).toEqual([]);
  });

  // Custom fields come from the SQL, so they carry no builder function to check.
  const column = (alias: string) => ({ alias, column: alias, type: "build", functionName: null });

  it("names the one axis a partly mapped pie still needs", () => {
    const errors = errorsFor({ type: "pie", queries: custom({ x: [column("family")], y: [] }) });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/value field/i);
  });

  it("names the one axis a partly mapped bar chart still needs", () => {
    const errors = errorsFor({ type: "bar", queries: custom({ x: [], y: [column("edits")] }) });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/X-Axis/);
  });

  it("checks the build page's custom mode too", () => {
    expect(
      errorsFor({ type: "bar", queries: custom({ x: [], y: [column("edits")] }) }, "build"),
    ).toHaveLength(1);
  });

  it.each(["stacked", "h-stacked", "area-stacked"])(
    "lets a custom %s chart draw without a breakdown, as it does today",
    (type) => {
      expect(
        errorsFor({ type, queries: custom({ x: [column("family")], y: [column("edits")] }) }),
      ).toEqual([]);
    },
  );

  it("keeps the builder's count limits off custom SQL", () => {
    const two = [column("edits"), column("net_bytes")];
    expect(
      errorsFor({ type: "area-stacked", queries: custom({ x: [column("a")], y: two }) }),
    ).toEqual([]);
    expect(errorsFor({ type: "metric", queries: custom({ x: [column("a")], y: two }) })).toEqual(
      [],
    );
    expect(errorsFor({ type: "line", queries: custom({ x: two, y: two }) })).toEqual([]);
  });

  it("asks a heatmap for its Z field and a geomap for its coordinates", () => {
    const xy = { x: [column("a")], y: [column("b")], z: [] };
    expect(errorsFor({ type: "heatmap", queries: custom(xy) })).toHaveLength(1);
    expect(errorsFor({ type: "geomap", queries: custom({}) })).toHaveLength(2);
  });

  it("accepts a fully mapped custom query without checking builder functions", () => {
    expect(
      errorsFor({
        type: "bar",
        queries: custom({ x: [column("family")], y: [column("edits"), column("net_bytes")] }),
      }),
    ).toEqual([]);
  });
});

describe("validatePanel on a PromQL formula", () => {
  const run = (queries: any[]) => {
    const errors: string[] = [];
    validatePanel(
      gt,
      { data: { type: "line", queryType: "promql", queries }, layout: { currentQueryIndex: 0 } },
      errors,
      true,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors.filter((e) => e.includes("is empty"));
  };

  it("accepts a formula whose query field is empty", () => {
    expect(
      run([
        { query: "up", config: {} },
        { query: "", config: { formula: "A * 2" } },
      ]),
    ).toEqual([]);
  });

  it("flags an empty formula", () => {
    expect(
      run([
        { query: "up", config: {} },
        { query: "", config: { formula: "" } },
      ]),
    ).toHaveLength(1);
  });
});

describe("validatePanel on heatmap settings", () => {
  const numericY = { alias: "y", args: [{ type: "field", value: { field: "took" } }] };
  const run = (config: any, { queryType = "sql", customQuery = false } = {}) => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type: "heatmap",
          queryType,
          config,
          queries: [{ customQuery, query: "", fields: { y: [numericY] } }],
        },
        layout: { currentQueryIndex: 0 },
        meta: {
          streamFields: { groupedFields: [{ schema: [{ name: "took", type: "Int64" }] }] },
        },
      },
      errors,
      false,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };

  it("blocks a bucket size that would leave the builder query empty", () => {
    expect(run({ heatmap_y_bucket: { mode: "size", size: 0 } })).toEqual([
      gt("dashboard.utils.heatmapYBucketSizeInvalid"),
    ]);
    expect(
      run({ heatmap_y_bucket: { mode: "size", size: 1 }, heatmap_y_min: 0, heatmap_y_max: 1e6 }),
    ).toHaveLength(1);
  });

  it("blocks inverted y and colour ranges, which the renderer would silently ignore", () => {
    expect(
      run({ heatmap_y_bucket: { mode: "log", base: 10 }, heatmap_y_min: 9, heatmap_y_max: 1 }),
    ).toEqual([gt("dashboard.utils.heatmapYRangeInverted")]);
    expect(run({ heatmap_color_min: 50, heatmap_color_max: 5 }, { queryType: "promql" })).toContain(
      gt("dashboard.utils.heatmapColorRangeInverted"),
    );
  });

  it("ignores bucket settings that do not apply to custom SQL", () => {
    expect(run({ heatmap_y_bucket: { mode: "size", size: 0 } }, { customQuery: true })).toEqual([]);
    expect(run({ heatmap_color_min: 1, heatmap_color_max: 5 })).toEqual([]);
  });
});

describe("validateConditions", () => {
  const t = gt as any;

  it("flags a filter added without a value, including inside groups", () => {
    const errors: string[] = [];
    validateConditions(
      t,
      [
        {
          filterType: "group",
          conditions: [
            {
              filterType: "condition",
              type: "condition",
              column: "level",
              operator: "=",
              value: "",
            },
            { filterType: "condition", type: "list", column: "job", values: [] },
          ],
        },
      ],
      errors,
    );
    expect(errors).toHaveLength(2);
  });

  it("accepts complete conditions", () => {
    const errors: string[] = [];
    validateConditions(
      t,
      [{ filterType: "condition", type: "condition", column: "a", operator: "Is Null" }],
      errors,
    );
    expect(errors).toHaveLength(0);
  });
});

describe("validatePanel on cartesian settings", () => {
  const run = (config: any, { type = "line", queryType = "sql" } = {}) => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type,
          queryType,
          config,
          queries: [
            {
              customQuery: true,
              query: "SELECT 1",
              fields: { x: [], y: [{ alias: "y_axis_1" }, { alias: "y_axis_2" }] },
            },
          ],
        },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      false,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };

  it("accepts every supported value and an empty config", () => {
    expect(run({})).toEqual([]);
    expect(
      run({
        tooltip_mode: "single",
        tooltip_sort: "asc",
        tooltip_time_format: "date",
        y_axis_scale: "log",
        y_axis_log_base: 2,
        line_style: "dotted",
        y_axis_hard_min: 1,
        y_axis_hard_max: 5,
        connect_nulls_threshold: 60,
        bar_radius: 4,
        mark_area: [{ axis: "y", from: "1", to: "2" }],
      }),
    ).toEqual([]);
    expect(run({ stack_mode: "percent" }, { type: "stacked" })).toEqual([]);
    expect(run({ sort_order: "desc" }, { type: "h-bar" })).toEqual([]);
    // A panel switched from a state timeline keeps its tooltip mode.
    expect(run({ tooltip_mode: "all_rows" })).toEqual([]);
  });

  it("rejects unsupported choices", () => {
    expect(run({ y_axis_scale: "sqrt", y_axis_log_base: 3 })).toEqual([
      gt("dashboard.utils.unsupportedConfigValue", {
        setting: gt("dashboard.yAxisScale"),
        value: "sqrt",
      }),
      gt("dashboard.utils.unsupportedConfigValue", {
        setting: gt("dashboard.yAxisLogBase"),
        value: "3",
      }),
    ]);
    expect(run({ stack_mode: "fill" }, { type: "stacked" })).toHaveLength(1);
  });

  it("rejects negative sizes, inverted soft ranges and a log axis from zero", () => {
    expect(run({ bar_radius: -1 })).toEqual([
      gt("dashboard.utils.configValueNotNegative", { setting: gt("dashboard.barRadius") }),
    ]);
    expect(run({ y_axis_hard_min: 5, y_axis_hard_max: 1 })).toEqual([
      gt("dashboard.utils.yAxisHardRangeInverted"),
    ]);
    expect(run({ y_axis_scale: "log", y_axis_min: 0 })).toEqual([
      gt("dashboard.utils.yAxisLogMinInvalid"),
    ]);
  });

  it("checks mark areas", () => {
    expect(run({ mark_area: [{ axis: "y", from: "1" }] })).toEqual([
      gt("dashboard.utils.markAreaIncomplete", { index: 1 }),
    ]);
    expect(run({ mark_area: [{ axis: "y", from: "low", to: "2" }] })).toEqual([
      gt("dashboard.utils.markAreaNotNumeric", { index: 1 }),
    ]);
    // The x axis of an h-bar is its value axis; its y axis holds category names.
    expect(run({ mark_area: [{ axis: "y", from: "a", to: "b" }] }, { type: "h-bar" })).toEqual([]);
  });

  it("checks scatter fields against the y fields", () => {
    expect(run({ scatter_size_field: "y_axis_2" }, { type: "scatter" })).toEqual([]);
    expect(run({ scatter_color_field: "nope" }, { type: "scatter" })).toEqual([
      gt("dashboard.utils.scatterFieldUnknown", { setting: gt("dashboard.scatterColorField") }),
    ]);
    expect(run({ scatter_size_min: 9, scatter_size_max: 2 }, { type: "scatter" })).toEqual([
      gt("dashboard.utils.scatterSizeRangeInverted"),
    ]);
  });

  it("skips charts that do not use the settings", () => {
    expect(run({ y_axis_scale: "sqrt" }, { type: "pie" })).toEqual([]);
  });
});

describe("validatePanel on metric, gauge, pie, table, heatmap, state timeline and geomap settings", () => {
  const run = (type: string, config: any) => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type,
          queryType: "sql",
          config,
          queries: [
            { customQuery: true, query: "SELECT 1", fields: { x: [], y: [{ alias: "y" }] } },
          ],
        },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      false,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };

  it("accepts every supported value", () => {
    expect(
      run("metric", {
        stat_text_mode: "value_and_name",
        value_font_size: 32,
      }),
    ).toEqual([]);
    expect(run("gauge", { gauge_style: "circle", gauge_segments: 10, gauge_neutral: -5 })).toEqual(
      [],
    );
    expect(
      run("donut", {
        pie_label_content: ["name", "percent"],
        pie_other_threshold: 5,
        donut_inner_radius: 60,
        sort_order: "asc",
      }),
    ).toEqual([]);
    expect(
      run("table", { table_density: "comfortable", table_footer_calcs: ["sum", "last"] }),
    ).toEqual([]);
    expect(run("heatmap", { heatmap_cell_gap: 0, heatmap_hide_below: -1 })).toEqual([]);
    expect(run("state-timeline", { state_value_align: "center" })).toEqual([]);
    expect(run("geomap", { map_cluster: true, map_cluster_radius: 60 })).toEqual([]);
  });

  it("accepts special value mappings with a known match and rejects any other", () => {
    const mappings = (match: unknown) => [
      { type: "value", value: "1", text: "One" },
      { type: "special", match, text: "x" },
    ];
    for (const match of ["null", "nan", "empty", "true", "false"]) {
      expect(run("table", { mappings: mappings(match) })).toEqual([]);
    }
    expect(run("metric", { mappings: mappings("zero") })).toEqual([
      gt("dashboard.utils.valueMappingSpecialInvalid", { index: 2 }),
    ]);
    expect(run("table", { mappings: mappings(undefined) })).toEqual([
      gt("dashboard.utils.valueMappingSpecialInvalid", { index: 2 }),
    ]);
  });

  it("rejects unsupported choices and list entries", () => {
    expect(run("metric", { stat_text_mode: "ratio" })).toEqual([
      gt("dashboard.utils.unsupportedConfigValue", {
        setting: gt("dashboard.statTextMode"),
        value: "ratio",
      }),
    ]);
    expect(run("table", { table_footer_calcs: ["sum", "median"] })).toEqual([
      gt("dashboard.utils.unsupportedConfigValue", {
        setting: gt("dashboard.tableFooterCalcs"),
        value: "median",
      }),
    ]);
    expect(run("gauge", { gauge_style: "dial" })).toHaveLength(1);
    expect(run("state-timeline", { state_value_align: "justify" })).toHaveLength(1);
    expect(run("state-timeline", { state_timeline_display: "cells" })).toEqual([]);
    expect(run("state-timeline", { state_timeline_display: "grid" })).toHaveLength(1);
  });

  it("rejects out-of-range numbers", () => {
    expect(run("gauge", { gauge_segments: 1 })).toEqual([
      gt("dashboard.utils.configValueOutOfRange", {
        setting: gt("dashboard.gaugeSegments"),
        min: "2",
        max: "100",
      }),
    ]);
    expect(run("donut", { donut_inner_radius: 99 })).toEqual([
      gt("dashboard.utils.configValueOutOfRange", {
        setting: gt("dashboard.donutInnerRadius"),
        min: "0",
        max: "95",
      }),
    ]);
    expect(run("pie", { pie_other_threshold: -1 })).toHaveLength(1);
    expect(run("metric", { value_font_size: 0 })).toHaveLength(1);
    expect(run("geomap", { map_cluster_radius: 0 })).toHaveLength(1);
    expect(run("heatmap", { heatmap_cell_gap: -2 })).toHaveLength(1);
    expect(run("heatmap", { heatmap_hide_below: "low" })).toEqual([
      gt("dashboard.utils.configValueNotNumeric", { setting: gt("dashboard.heatmapHideBelow") }),
    ]);
  });

  it("blocks Save for panel Decimals outside 0–100 on every chart type", () => {
    const decimalsError = gt("dashboard.utils.configValueOutOfRange", {
      setting: gt("dashboard.decimals"),
      min: "0",
      max: "100",
    });
    for (const type of ["line", "metric", "table", "pie", "area-stacked"]) {
      expect(run(type, { decimals: 101 })).toContainEqual(decimalsError);
      expect(run(type, { decimals: -1 })).toContainEqual(decimalsError);
    }
    expect(run("metric", { decimals: "abc" })).toEqual([decimalsError]);
    for (const decimals of [0, 2, 100, "", null, undefined]) {
      expect(run("metric", { decimals })).toEqual([]);
    }
  });

  it("blocks Save for a series override's Decimals outside 0–100", () => {
    const override = (matchBy: string, value: string, decimals: unknown) => ({
      field: { matchBy, value },
      config: [{ type: "decimals", value: decimals }],
    });
    expect(
      run("metric", {
        override_config: [
          override("series", "cpu", 500),
          override("series_regex", "^mem", -1),
          override("series", "ok", 4),
        ],
      }),
    ).toEqual([
      gt("dashboard.utils.seriesOverrideDecimalsOutOfRange", { series: "cpu", max: "100" }),
      gt("dashboard.utils.seriesOverrideDecimalsOutOfRange", { series: "^mem", max: "100" }),
    ]);
    // Table column overrides have no Decimals setting, so their config is left alone.
    expect(run("table", { override_config: [override("name", "col", 500)] })).toEqual([]);
  });

  it.each(["state-timeline", "logs", "alert-list", "html", "markdown"])(
    "does not block Save on %s, which shows no Decimals field",
    (type) => {
      const errors = run(type, {
        decimals: 101,
        override_config: [
          {
            field: { matchBy: "series", value: "cpu" },
            config: [{ type: "decimals", value: 500 }],
          },
        ],
      });
      expect(errors.filter((e) => String(e).includes("Decimals"))).toEqual([]);
    },
  );

  it.each(["table", "heatmap", "sankey"])(
    "does not block Save on %s for a series override left from another chart type",
    (type) => {
      const errors = run(type, {
        override_config: [
          {
            field: { matchBy: "series", value: "cpu" },
            config: [{ type: "decimals", value: 500 }],
          },
        ],
      });
      expect(errors.filter((e) => String(e).includes("Decimals"))).toEqual([]);
    },
  );

  it("ignores settings of another chart type", () => {
    expect(
      run("line", { stat_text_mode: "ratio", gauge_segments: 1, table_density: "huge" }),
    ).toEqual([]);
  });
});

describe("validatePanel on distribution", () => {
  const field = (alias: string) => ({
    alias,
    column: alias,
    label: alias,
    type: "raw",
    rawQuery: alias,
  });
  const run = (type: string, fields: any, config: any = {}, queryType = "sql") => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type,
          queryType,
          config,
          queries: [
            {
              customQuery: queryType === "promql",
              query: "SELECT 1",
              fields: { x: [], y: [], breakdown: [], z: [], ...fields },
            },
          ],
        },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      true,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };

  it("accepts y fields and a breakdown", () => {
    expect(run("distribution", { y: [field("a"), field("b")], breakdown: [field("s")] })).toEqual(
      [],
    );
  });

  it("rejects a missing y and any x field", () => {
    expect(run("distribution", { y: [] })).toHaveLength(1);
    expect(run("distribution", { x: [field("ts")], y: [field("v")] })[0]).toMatch(
      /not allowed for the distribution chart/,
    );
  });

  it("is not allowed on PromQL", () => {
    const unsupported = gt("dashboard.utils.promqlChartTypeUnsupported");
    expect(run("distribution", {}, {}, "promql")).toContain(unsupported);
  });

  it("checks the allowed values and ranges of the bucket keys", () => {
    const y = { y: [field("v")] };
    expect(
      run("distribution", y, {
        distribution_bucket_count: 20,
        distribution_bucket_size: 0.5,
        distribution_bucket_offset: -1,
      }),
    ).toEqual([]);
    expect(run("distribution", y, { distribution_bucket_count: 0 })).toHaveLength(1);
    expect(run("distribution", y, { distribution_bucket_count: 5000 })).toHaveLength(1);
    expect(run("distribution", y, { distribution_bucket_size: 0 })).toHaveLength(1);
    expect(run("distribution", y, { distribution_bucket_offset: "x" })).toHaveLength(1);
    expect(
      run("distribution", y, { distribution_bucket_count: 0, distribution_bucket_size: 5 }),
    ).toHaveLength(0);
  });

  it("gives a config field the same range message the save shows, only when it is out of range", () => {
    const panel = (config: Record<string, unknown>) => ({ type: "distribution", config });
    expect(
      panelConfigRangeError(
        gt,
        panel({ distribution_bucket_count: 0 }),
        "distribution_bucket_count",
      ),
    ).toBe("Bucket count must be between 1 and 1000");
    expect(
      panelConfigRangeError(
        gt,
        panel({ distribution_bucket_size: -2 }),
        "distribution_bucket_size",
      ),
    ).toBe("Bucket size must be greater than 0");
    expect(
      panelConfigRangeError(
        gt,
        panel({ distribution_bucket_count: 20 }),
        "distribution_bucket_count",
      ),
    ).toBe("");
    expect(panelConfigRangeError(gt, panel({}), "distribution_bucket_size")).toBe("");
    expect(
      panelConfigRangeError(
        gt,
        { type: "bar", config: { distribution_bucket_count: 0 } },
        "distribution_bucket_count",
      ),
    ).toBe("");
  });

  it("lists distribution as an importable panel type", () => {
    const errors = validateDashboardJson(gt, {
      dashboardId: "d",
      title: "t",
      tabs: [
        {
          tabId: "default",
          name: "Default",
          panels: [
            { type: "distribution", id: "p", title: "t", layout: { x: 0, y: 0, w: 1, h: 1 } },
          ],
        },
      ],
    });
    expect(errors.filter((error) => /unsupported|not supported/i.test(error))).toEqual([]);
  });
});
describe("validatePanel on sunburst", () => {
  const field = (alias: string) => ({
    alias,
    column: alias,
    label: alias,
    type: "raw",
    rawQuery: alias,
  });
  const run = (type: string, fields: any, config: any = {}, queryType = "sql") => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type,
          queryType,
          config,
          queries: [
            {
              customQuery: queryType === "promql",
              query: "SELECT 1",
              fields: { x: [], y: [], breakdown: [], z: [], ...fields },
            },
          ],
        },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      true,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };

  it("accepts one group, one size and a sub-group", () => {
    expect(
      run("sunburst", { x: [field("region")], y: [field("count")], breakdown: [field("s")] }),
    ).toEqual([]);
  });

  it("rejects a missing group", () => {
    expect(run("sunburst", { x: [], y: [field("c")] })).toHaveLength(1);
  });

  it("accepts several group rings plus a sub-group up to five levels", () => {
    const x = ["region", "service", "host", "pod"].map(field);
    expect(run("sunburst", { x, y: [field("c")], breakdown: [field("s")] })).toEqual([]);
  });

  it("rejects more than five levels across the group and sub-group fields", () => {
    const x = ["a", "b", "c", "d", "e"].map(field);
    const errors = run("sunburst", { x, y: [field("c")], breakdown: [field("s")] });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("at most 5 levels");
  });

  it("accepts a count or a sum as the size and rejects an aggregation the rings cannot add up", () => {
    const sizeError = gt("dashboard.utils.sizeMustBeCountOrSum");
    // The function list is mocked empty here, so only the size rule's own error is checked.
    const errorsWith = (functionName: string) =>
      run("sunburst", {
        x: [field("region")],
        y: [{ alias: "y_axis_1", type: "build", functionName, args: [] }],
      });
    expect(errorsWith("count")).not.toContain(sizeError);
    expect(errorsWith("sum")).not.toContain(sizeError);
    for (const fn of ["avg", "max", "count-distinct", "p95"]) {
      expect(errorsWith(fn), fn).toContain(sizeError);
    }
  });

  it("is not allowed on PromQL", () => {
    expect(run("sunburst", {}, {}, "promql")).toContain(
      gt("dashboard.utils.promqlChartTypeUnsupported"),
    );
  });

  it("is an importable panel type", () => {
    const errors = validateDashboardJson(gt, {
      dashboardId: "d",
      title: "t",
      tabs: [
        {
          tabId: "default",
          name: "Default",
          panels: [{ type: "sunburst", id: "p", title: "t", layout: { x: 0, y: 0, w: 1, h: 1 } }],
        },
      ],
    });
    expect(errors.filter((error) => /unsupported|not supported/i.test(error))).toEqual([]);
  });
});
describe("validatePanel on the alert list", () => {
  const run = (config: any = {}, queryType = "") => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type: "alert-list",
          queryType,
          config,
          queries: [
            {
              query: "",
              customQuery: false,
              fields: { x: [], y: [], breakdown: [], z: [] },
            },
          ],
        },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      true,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };

  it("asks nothing of an alert list, which has no query", () => {
    expect(run()).toEqual([]);
  });

  it("checks the allowed values and types of the new keys", () => {
    const unsupported = (label: I18nKey, value: string) =>
      gt("dashboard.utils.unsupportedConfigValue", { setting: gt(label), value });
    const outOfRange = gt("dashboard.utils.configValueOutOfRange", {
      setting: gt("dashboard.alertListMax"),
      min: "1",
      max: "1000",
    });
    expect(
      run({ alert_list_sort: "time", alert_list_state: ["firing", "paused"], alert_list_max: 5 }),
    ).toEqual([]);
    expect(run({ alert_list_sort: "owner" })).toEqual([
      unsupported("dashboard.alertListSort", "owner"),
    ]);
    expect(run({ alert_list_state: ["firing", "muted"] })).toEqual([
      unsupported("dashboard.alertListState", "muted"),
    ]);
    expect(run({ alert_list_max: 0 })).toEqual([outOfRange]);
    expect(run({ alert_list_max: 5000 })).toEqual([outOfRange]);
  });

  it("does not allow the alert list on PromQL", () => {
    expect(run({}, "promql")).toContain(gt("dashboard.utils.promqlChartTypeUnsupported"));
  });

  it("lists the alert list as an importable panel type", () => {
    const errors = validateDashboardJson(gt, {
      dashboardId: "d",
      title: "t",
      tabs: [
        {
          tabId: "default",
          name: "Default",
          panels: [
            {
              type: "alert-list",
              id: "p-alert-list",
              title: "t",
              layout: { x: 0, y: 0, w: 1, h: 1, i: "alert-list" },
              queries: [{ query: "SELECT 1", customQuery: true, fields: {} }],
            },
          ],
        },
      ],
    });
    expect(errors.filter((error) => /unsupported|not supported/i.test(error))).toEqual([]);
  });
});
describe("validateImportedDashboardJson panel settings", () => {
  const dashboard = (config: Record<string, unknown>, type = "alert-list", id = "p-alerts") => ({
    dashboardId: "d",
    title: "t",
    version: "v3",
    tabs: [
      {
        tabId: "default",
        name: "Default",
        panels: [
          {
            type,
            id,
            title: "t",
            layout: { x: 0, y: 0, w: 1, h: 1, i: "1" },
            queries: [{ query: "", customQuery: false, fields: {} }],
            config,
          },
        ],
      },
    ],
  });
  const importErrors = (config: Record<string, unknown>, type?: string, id?: string) =>
    validateImportedDashboardJson(gt, dashboard(config, type, id));
  const listError = (id: string, label: I18nKey, value: string) =>
    gt("dashboard.utils.panelErrorPrefix", {
      id,
      error: gt("dashboard.utils.unsupportedConfigValue", { setting: gt(label), value }),
    });

  it("leaves Edit JSON's gate as it was, so a stored value only an import refuses still saves", () => {
    const stored = dashboard({ alert_list_max: 5000, alert_list_state: ["silenced"] });
    expect(validateDashboardJson(gt, stored)).toEqual([]);
    expect(validateImportedDashboardJson(gt, stored)).toHaveLength(2);
  });

  it("refuses the range and list values the panel editor refuses", () => {
    const errors = importErrors({
      alert_list_max: 5000,
      alert_list_state: ["silenced", "firing"],
      alert_list_sort: "bogus",
      alert_list_folder: "does_not_exist_123",
    });
    expect(errors).toEqual([
      listError("p-alerts", "dashboard.alertListState", "silenced"),
      gt("dashboard.utils.panelErrorPrefix", {
        id: "p-alerts",
        error: gt("dashboard.utils.configValueOutOfRange", {
          setting: gt("dashboard.alertListMax"),
          min: "1",
          max: "1000",
        }),
      }),
    ]);
  });

  it("refuses another panel type's range and list values the same way", () => {
    expect(importErrors({ table_footer_calcs: ["bogus"] }, "table", "p-table")).toEqual([
      listError("p-table", "dashboard.tableFooterCalcs", "bogus"),
    ]);
    expect(importErrors({ gauge_segments: 1 }, "gauge", "p-gauge")).toContain(
      gt("dashboard.utils.panelErrorPrefix", {
        id: "p-gauge",
        error: gt("dashboard.utils.configValueOutOfRange", {
          setting: gt("dashboard.gaugeSegments"),
          min: "2",
          max: "100",
        }),
      }),
    );
  });

  it("refuses Decimals outside 0–100 on the panel and on a series override", () => {
    const panelError = (error: string) =>
      gt("dashboard.utils.panelErrorPrefix", { id: "p-line", error });
    expect(importErrors({ decimals: 101 }, "line", "p-line")).toEqual([
      panelError(
        gt("dashboard.utils.configValueOutOfRange", {
          setting: gt("dashboard.decimals"),
          min: "0",
          max: "100",
        }),
      ),
    ]);
    const seriesOverride = {
      override_config: [
        { field: { matchBy: "series", value: "cpu" }, config: [{ type: "decimals", value: 500 }] },
      ],
    };
    expect(importErrors(seriesOverride, "line", "p-line")).toEqual([
      panelError(
        gt("dashboard.utils.seriesOverrideDecimalsOutOfRange", { series: "cpu", max: "100" }),
      ),
    ]);
    const timelineErrors = importErrors({ decimals: 101, ...seriesOverride }, "state-timeline");
    expect(timelineErrors.filter((e) => String(e).includes("Decimals"))).toEqual([]);
  });

  it("accepts in-range values and an unknown single choice, which a newer version may add", () => {
    expect(
      importErrors({ alert_list_max: 5, alert_list_state: ["firing"], alert_list_sort: "bogus" }),
    ).toEqual([]);
  });
});
describe("validatePanel on the flame graph", () => {
  const run = (
    type: string,
    query: Partial<{ query: string; customQuery: boolean }>,
    config: any = {},
    queryType = "sql",
  ) => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type,
          queryType,
          config,
          queries: [
            {
              query: "",
              customQuery: false,
              fields: { x: [], y: [], breakdown: [], z: [] },
              ...query,
            },
          ],
        },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      true,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };
  const sql = { customQuery: true, query: 'SELECT * FROM "demo_app"' };

  it("needs a query but asks for no builder fields", () => {
    expect(run("flame-graph", sql)).toEqual([]);
    const empty = gt("dashboard.utils.queryIsEmpty", { index: 1 });
    expect(run("flame-graph", { customQuery: true, query: "" })).toEqual([empty]);
  });

  it("is not allowed on PromQL", () => {
    const unsupported = gt("dashboard.utils.promqlChartTypeUnsupported");
    expect(run("flame-graph", { customQuery: true, query: "up" }, {}, "promql")).toContain(
      unsupported,
    );
  });

  it("is an importable panel type", () => {
    const errors = validateDashboardJson(gt, {
      dashboardId: "d",
      title: "t",
      tabs: [
        {
          tabId: "default",
          name: "Default",
          panels: [
            {
              type: "flame-graph",
              id: "p-flame-graph",
              title: "t",
              layout: { x: 0, y: 0, w: 1, h: 1, i: "flame-graph" },
              queries: [{ query: "SELECT 1", customQuery: true, fields: {} }],
            },
          ],
        },
      ],
    });
    expect(errors.filter((error) => /unsupported|not supported/i.test(error))).toEqual([]);
  });
});

describe("validatePanel on a gauge range", () => {
  const run = (configs: any[], type = "gauge") => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type,
          queryType: "promql",
          queries: configs.map((config) => ({ query: "up", config })),
        },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      true,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };
  const message = gt("dashboard.utils.gaugeMinBelowMax");

  it("blocks a fixed range whose min is not below its max", () => {
    expect(run([{ min: 20, max: 10 }])).toEqual([message]);
    expect(run([{ min: 0, max: 0 }])).toEqual([message]);
  });

  it("accepts a valid fixed range and any auto range", () => {
    expect(run([{ min: -50, max: 0 }])).toEqual([]);
    expect(run([{ range_mode: "auto", min: 20, max: 10 }])).toEqual([]);
  });

  it("names the query when the panel has several", () => {
    expect(
      run([
        { min: 0, max: 100 },
        { min: 5, max: 1 },
      ]),
    ).toEqual([gt("dashboard.utils.queryErrorPrefix", { index: 2, error: message })]);
  });

  it("blocks a bar gauge fixed range whose min is not below its max, but not its default auto range", () => {
    expect(run([{ range_mode: "fixed", min: 30000, max: 10000 }], "bar-gauge")).toEqual([message]);
    expect(run([{ range_mode: "fixed", min: 20000, max: 20000 }], "bar-gauge")).toEqual([message]);
    expect(run([{ range_mode: "fixed", min: 0, max: 40000 }], "bar-gauge")).toEqual([]);
    expect(run([{ min: 20, max: 10 }], "bar-gauge")).toEqual([]);
  });
});

describe("validatePanel line thickness", () => {
  const run = (type: string, line_thickness: unknown) => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: { type, queryType: "promql", queries: [{ query: "up" }], config: { line_thickness } },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      true,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors.filter((e) => e === gt("dashboard.lineThicknessRange", { max: 10 }));
  };

  it.each([0, -1, 10.5, 500])("blocks saving a %s thickness on a line or area panel", (value) => {
    for (const type of ["line", "area", "area-stacked"]) expect(run(type, value)).toHaveLength(1);
  });

  it.each([null, undefined, 0.5, 1.5, 10])("accepts a %s thickness", (value) => {
    expect(run("line", value)).toEqual([]);
  });

  it("ignores the thickness of a chart that does not draw lines", () => {
    expect(run("bar", 0)).toEqual([]);
  });
});

describe("validatePanel scatter point size", () => {
  const run = (type: string, size: unknown) => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type,
          queryType: "promql",
          config: { symbol_size: size },
          queries: [{ query: "up", config: {}, fields: { x: [], y: [], filter: {} } }],
        },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      false,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors.filter((e) => e.includes(gt("dashboard.pointSize")));
  };

  it("blocks save for a size of 0 or less, or above the max", () => {
    expect(run("scatter", 0)).toHaveLength(1);
    expect(run("scatter", 5000)).toHaveLength(1);
  });

  it("accepts an unset or valid size, and ignores the key on other charts", () => {
    expect(run("scatter", null)).toEqual([]);
    expect(run("scatter", 0.5)).toEqual([]);
    expect(run("line", 0)).toEqual([]);
  });
});

describe("validatePanel bar width", () => {
  const run = (type: string, queryType: string, barWidth: unknown) => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type,
          queryType,
          config: { bar_width: barWidth },
          queries: [{ query: "up", config: {}, fields: { x: [], y: [], filter: {} } }],
        },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      false,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors.filter((e) => e.includes(gt("dashboard.barWidth")));
  };

  it("blocks save for an invalid width where the input is shown", () => {
    expect(run("h-bar", "sql", 0)).toHaveLength(1);
    expect(run("h-bar", "sql", 12.6)).toHaveLength(1);
    expect(run("stacked", "promql", 5000)).toHaveLength(1);
  });

  it("accepts an unset or valid width, and ignores a width the chart type does not use", () => {
    expect(run("h-bar", "sql", null)).toEqual([]);
    expect(run("h-bar", "sql", 13)).toEqual([]);
    expect(run("stacked", "sql", -3)).toEqual([]);
  });
});

describe("validatePanel on bar gauge", () => {
  const field = (alias: string) => ({
    alias,
    column: alias,
    label: alias,
    type: "raw",
    rawQuery: alias,
  });
  const run = (fields: any, config: any = {}, queryType = "sql") => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type: "bar-gauge",
          queryType,
          config,
          queries: [
            {
              customQuery: queryType === "promql",
              query: "SELECT 1",
              fields: { x: [], y: [], breakdown: [], z: [], ...fields },
            },
          ],
        },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      true,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };

  it("accepts one value with or without a label field, and rejects no value", () => {
    expect(run({ y: [field("count")] })).toEqual([]);
    expect(run({ x: [field("service")], y: [field("count")] })).toEqual([]);
    expect(run({ y: [] })).toHaveLength(1);
  });

  it("allows PromQL", () => {
    expect(run({}, {}, "promql")).not.toContain(gt("dashboard.utils.promqlChartTypeUnsupported"));
  });

  it("checks the allowed mode and orientation values", () => {
    const y = { y: [field("v")] };
    expect(run(y, { bar_gauge_mode: "lcd", bar_gauge_orientation: "vertical" })).toEqual([]);
    expect(run(y, { bar_gauge_mode: "neon" })).toHaveLength(1);
    expect(run(y, { bar_gauge_orientation: "diagonal" })).toHaveLength(1);
  });

  it("is an importable panel type", () => {
    const errors = validateDashboardJson(gt, {
      dashboardId: "d",
      title: "t",
      tabs: [
        {
          tabId: "default",
          name: "Default",
          panels: [{ type: "bar-gauge", id: "p", title: "t", layout: { x: 0, y: 0, w: 1, h: 1 } }],
        },
      ],
    });
    expect(errors.filter((error) => /unsupported|not supported/i.test(error))).toEqual([]);
  });
});
describe("validatePanel on a treemap", () => {
  const field = (alias: string) => ({
    alias,
    column: alias,
    label: alias,
    type: "raw",
    rawQuery: alias,
  });
  const run = (fields: any, queryType = "sql") => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type: "treemap",
          queryType,
          config: {},
          queries: [
            {
              customQuery: queryType === "promql",
              query: "SELECT 1",
              fields: { x: [], y: [], breakdown: [], z: [], ...fields },
            },
          ],
        },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      true,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };

  it("accepts one x, one y and one breakdown", () => {
    expect(run({ x: [field("service")], y: [field("count")], breakdown: [field("r")] })).toEqual(
      [],
    );
  });

  it("rejects a missing x and a second y", () => {
    expect(run({ x: [], y: [field("c"), field("d")] })).toHaveLength(2);
  });

  it("accepts several group fields as nested levels", () => {
    expect(
      run({ x: [field("region"), field("service"), field("host")], y: [field("count")] }),
    ).toEqual([]);
  });

  it("rejects more than five levels across the group fields and the sub-group", () => {
    const x = ["a", "b", "c", "d", "e"].map(field);
    expect(run({ x, y: [field("count")], breakdown: [field("f")] })).toEqual([
      gt("dashboard.utils.treemapTooManyLevels", { count: 5 }),
    ]);
  });

  it("accepts a count or sum size and rejects a size a parent tile cannot add up", () => {
    const size = (functionName: string) => ({
      ...field("y_axis_1"),
      type: "build",
      functionName,
      args: [{ type: "field", value: { field: "latency" } }],
    });
    const x = [field("region"), field("service")];
    const sizeError = gt("dashboard.utils.sizeMustBeCountOrSum");
    expect(run({ x, y: [size("count")] })).not.toContain(sizeError);
    expect(run({ x, y: [size("sum")] })).not.toContain(sizeError);
    expect(run({ x, y: [size("avg")] })).toContain(sizeError);
    expect(run({ x, y: [size("count-distinct")] })).toContain(sizeError);
  });

  it("is not supported on PromQL", () => {
    expect(run({}, "promql")).toContain(gt("dashboard.utils.promqlChartTypeUnsupported"));
  });

  it("is an importable panel type", () => {
    const errors = validateDashboardJson(gt, {
      dashboardId: "d",
      title: "t",
      tabs: [
        {
          tabId: "default",
          name: "Default",
          panels: [{ type: "treemap", id: "p", title: "t", layout: { x: 0, y: 0, w: 1, h: 1 } }],
        },
      ],
    });
    expect(errors.filter((error) => /unsupported|not supported/i.test(error))).toEqual([]);
  });
});
describe("validatePanel on funnel", () => {
  const field = (alias: string) => ({
    alias,
    column: alias,
    label: alias,
    type: "raw",
    rawQuery: alias,
  });
  const run = (type: string, fields: any, config: any = {}, queryType = "sql") => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type,
          queryType,
          config,
          queries: [
            {
              customQuery: queryType === "promql",
              query: "SELECT 1",
              fields: { x: [], y: [], breakdown: [], z: [], ...fields },
            },
          ],
        },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      true,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };

  it("accepts one stage field and one value field", () => {
    expect(run("funnel", { x: [field("stage")], y: [field("count")] })).toEqual([]);
  });

  it("rejects a funnel without a value field", () => {
    expect(run("funnel", { x: [field("stage")], y: [] })).toHaveLength(1);
  });

  it("does not allow a funnel on PromQL", () => {
    expect(run("funnel", {}, {}, "promql")).toContain(
      gt("dashboard.utils.promqlChartTypeUnsupported"),
    );
  });

  it("checks the allowed values of the funnel keys", () => {
    const funnel = { x: [field("stage")], y: [field("v")] };
    expect(run("funnel", funnel, { funnel_sort: "none", funnel_orient: "horizontal" })).toEqual([]);
    expect(run("funnel", funnel, { funnel_sort: "random" })).toHaveLength(1);
    expect(run("funnel", funnel, { funnel_orient: "diagonal" })).toHaveLength(1);
  });

  it("lists funnel as an importable panel type", () => {
    const errors = validateDashboardJson(gt, {
      dashboardId: "d",
      title: "t",
      tabs: [
        {
          tabId: "default",
          name: "Default",
          panels: [{ type: "funnel", id: "p", title: "t", layout: { x: 0, y: 0, w: 1, h: 1 } }],
        },
      ],
    });
    expect(errors.filter((error) => /unsupported|not supported/i.test(error))).toEqual([]);
  });
});
describe("validatePanel on node graph", () => {
  const field = (alias: string) => ({
    alias,
    column: alias,
    label: alias,
    type: "raw",
    rawQuery: alias,
  });
  const run = (fields: any, config: any = {}, queryType = "sql") => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type: "node-graph",
          queryType,
          config,
          queries: [
            {
              customQuery: queryType === "promql",
              query: "SELECT 1",
              fields: { x: [], y: [], breakdown: [], z: [], ...fields },
            },
          ],
        },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      true,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };
  const edges = { source: field("source"), target: field("target"), value: field("value") };

  it("accepts source, target and value fields", () => {
    expect(run(edges)).toEqual([]);
  });

  it("asks for the target and value when only the source is set", () => {
    expect(run({ source: field("source") })).toHaveLength(2);
  });

  it("is not allowed on PromQL", () => {
    expect(run({}, {}, "promql")).toContain(gt("dashboard.utils.promqlChartTypeUnsupported"));
  });

  it("checks the layout value", () => {
    expect(run(edges, { node_graph_layout: "circular" })).toEqual([]);
    expect(run(edges, { node_graph_layout: "tree" })).toHaveLength(1);
  });

  it("is an importable panel type", () => {
    const errors = validateDashboardJson(gt, {
      dashboardId: "d",
      title: "t",
      tabs: [
        {
          tabId: "default",
          name: "Default",
          panels: [{ type: "node-graph", id: "p", title: "t", layout: { x: 0, y: 0, w: 1, h: 1 } }],
        },
      ],
    });
    expect(errors.filter((error) => /unsupported|not supported/i.test(error))).toEqual([]);
  });
});

describe("validatePanel on box plot", () => {
  const field = (alias: string) => ({
    alias,
    column: alias,
    label: alias,
    type: "raw",
    rawQuery: alias,
  });
  const run = (fields: any, config: any = {}, queryType = "sql") => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type: "boxplot",
          queryType,
          config,
          queries: [
            {
              customQuery: queryType === "promql",
              query: "SELECT 1",
              fields: { x: [], y: [], breakdown: [], z: [], ...fields },
            },
          ],
        },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      true,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };

  it("accepts one y field with at most one x category", () => {
    expect(run({ y: [field("latency")] })).toEqual([]);
    expect(run({ x: [field("service")], y: [field("latency")] })).toEqual([]);
  });

  it("rejects a second x field or a missing y field", () => {
    expect(run({ x: [field("a"), field("b")], y: [field("v")] })[0]).toMatch(/at most one field/);
    expect(run({ y: [] })).toHaveLength(1);
  });

  it("does not allow box plot on PromQL", () => {
    expect(run({}, {}, "promql")).toContain(gt("dashboard.utils.promqlChartTypeUnsupported"));
  });

  it("checks the allowed whisker values", () => {
    expect(run({ y: [field("v")] }, { boxplot_whisker: "iqr" })).toEqual([]);
    expect(run({ y: [field("v")] }, { boxplot_whisker: "p99" })).toHaveLength(1);
  });

  describe("value type", () => {
    const column = (name: string) => ({
      alias: "y_axis_1",
      column: name,
      functionName: null,
      isDerived: false,
      args: [{ type: "field", value: { field: name } }],
    });
    const schema = [
      { name: "status_text", type: "Utf8" },
      { name: "latency_ms", type: "Float64" },
      { name: "bytes", type: "Int64" },
      { name: "untyped" },
    ];
    const check = (y: any, customQuery = false) => {
      const errors: string[] = [];
      validatePanel(
        gt,
        {
          data: {
            type: "boxplot",
            queryType: "sql",
            config: {},
            queries: [{ customQuery, query: "", fields: { x: [], y: [y], z: [], breakdown: [] } }],
          },
          layout: { currentQueryIndex: 0 },
          meta: { streamFields: { groupedFields: [{ stream_alias: null, schema }] } },
        },
        errors,
        false,
        [],
        "dashboard",
        { state: { zoConfig: {} } },
        () => true,
      );
      return errors;
    };

    it("blocks a builder value the stream types as text", () => {
      expect(check(column("status_text"))).toEqual([gt("dashboard.utils.boxplotValueNotNumeric")]);
    });

    it("accepts numeric, untyped and custom SQL values", () => {
      expect(check(column("latency_ms"))).toEqual([]);
      expect(check(column("bytes"))).toEqual([]);
      expect(check(column("untyped"))).toEqual([]);
      expect(check(column("status_text"), true)).toEqual([]);
    });

    it("accepts a text column wrapped in a function, whose result type is unknown here", () => {
      expect(check({ ...column("status_text"), functionName: "length" })).toEqual([]);
    });
  });

  it("lists box plot as an importable panel type", () => {
    const errors = validateDashboardJson(gt, {
      dashboardId: "d",
      title: "t",
      tabs: [
        {
          tabId: "default",
          name: "Default",
          panels: [{ type: "boxplot", id: "p", title: "t", layout: { x: 0, y: 0, w: 1, h: 1 } }],
        },
      ],
    });
    expect(errors.filter((error) => /unsupported|not supported/i.test(error))).toEqual([]);
  });
});

describe("validatePanel on logs", () => {
  const run = (
    query: Partial<{ query: string; customQuery: boolean }>,
    config: any = {},
    queryType = "sql",
  ) => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type: "logs",
          queryType,
          config,
          queries: [
            {
              query: "",
              customQuery: false,
              fields: { x: [], y: [], breakdown: [], z: [] },
              ...query,
            },
          ],
        },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      true,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };
  const sql = { customQuery: true, query: 'SELECT * FROM "demo_app"' };

  it("needs a query but asks for no builder fields", () => {
    expect(run(sql)).toEqual([]);
    expect(run({ customQuery: true, query: "" })).toEqual([
      gt("dashboard.utils.queryIsEmpty", { index: 1 }),
    ]);
  });

  it("checks the allowed values of the order key", () => {
    expect(run(sql, { logs_order: "oldest" })).toEqual([]);
    expect(run(sql, { logs_order: "random" })).toHaveLength(1);
  });

  it("is not allowed on PromQL", () => {
    expect(run({ customQuery: true, query: "up" }, {}, "promql")).toContain(
      gt("dashboard.utils.promqlChartTypeUnsupported"),
    );
  });

  it("is an importable panel type", () => {
    const errors = validateDashboardJson(gt, {
      dashboardId: "d",
      title: "t",
      tabs: [
        {
          tabId: "default",
          name: "Default",
          panels: [
            {
              type: "logs",
              id: "p-logs",
              title: "t",
              layout: { x: 0, y: 0, w: 1, h: 1, i: "logs" },
              queries: [{ query: "SELECT 1", customQuery: true, fields: {} }],
            },
          ],
        },
      ],
    });
    expect(errors.filter((error) => /unsupported|not supported/i.test(error))).toEqual([]);
  });
});

describe.each([
  ["treemap", "dashboard.utils.treemapOneQuery"],
  ["funnel", "dashboard.utils.funnelOneQuery"],
] as const)("validatePanel on a %s with more than one query", (type, messageKey) => {
  const field = (alias: string) => ({
    alias,
    column: alias,
    label: alias,
    type: "raw",
    rawQuery: alias,
  });
  const query = (hide = false) => ({
    customQuery: false,
    query: "SELECT 1",
    fields: { x: [field("region")], y: [field("count")], breakdown: [], z: [] },
    config: { hide },
  });
  const run = (queries: ReturnType<typeof query>[]) => {
    const errors: string[] = [];
    validatePanel(
      gt,
      { data: { type, queryType: "sql", config: {}, queries }, layout: {} },
      errors,
      true,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };
  const oneQuery = gt(messageKey);

  it("rejects two visible queries and accepts one visible beside a hidden one", () => {
    expect(run([query(), query()])).toContain(oneQuery);
    expect(run([query(), query(true)])).toEqual([]);
    expect(run([query()])).toEqual([]);
  });

  it("still imports a saved multi-query panel, which draws its first visible query", () => {
    const errors = validateDashboardJson(gt, {
      dashboardId: "d",
      title: "t",
      version: "v3",
      tabs: [
        {
          tabId: "default",
          name: "Default",
          panels: [
            {
              type,
              id: "p-tree",
              title: "t",
              layout: { x: 0, y: 0, w: 1, h: 1, i: "tree" },
              queries: [query(), query()],
            },
          ],
        },
      ],
    });
    expect(errors).toEqual([]);
  });
});

describe("keepLoadedPanelChoices", () => {
  const errorsFor = (data: any) => {
    const errors: string[] = [];
    validatePanel(
      gt,
      { data, layout: { currentQueryIndex: 0 } },
      errors,
      true,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };
  const logsPanel = (config: any) => ({
    type: "logs",
    queryType: "sql",
    config,
    queries: [{ query: 'SELECT * FROM "s"', customQuery: true, fields: {} }],
  });

  it("lets a loaded unknown choice save unchanged, without removing it", () => {
    const panel = logsPanel({ logs_order: "sideways", logs_wrap: true });
    keepLoadedPanelChoices(panel);
    expect(errorsFor(panel)).toEqual([]);
    expect(panel.config).toEqual({ logs_order: "sideways", logs_wrap: true });
  });

  it("still rejects an unknown value the panel did not load with", () => {
    const panel = logsPanel({ logs_order: "sideways" });
    keepLoadedPanelChoices(panel);
    panel.config.logs_order = "random";
    expect(errorsFor(panel)).toEqual([
      gt("dashboard.utils.unsupportedConfigValue", {
        setting: gt("dashboard.logsOrder"),
        value: "random",
      }),
    ]);
    expect(errorsFor(logsPanel({ logs_order: "sideways" }))).toHaveLength(1);
    keepLoadedPanelChoices({ type: "logs" });
  });

  const sqlPanel = (type: string, config: any) => ({
    type,
    queryType: "sql",
    config,
    queries: [
      { query: "SELECT 1", customQuery: true, fields: { x: [], y: [{ alias: "y" }], z: [] } },
    ],
  });
  const unsupported = (label: I18nKey, value: string) =>
    gt("dashboard.utils.unsupportedConfigValue", { setting: gt(label), value });

  it.each([
    ["line", { y_axis_scale: "sqrt" }, unsupported("dashboard.yAxisScale", "sqrt")],
    ["line", { y_axis_log_base: 3 }, unsupported("dashboard.yAxisLogBase", "3")],
    ["bar", { sort_order: "random" }, unsupported("dashboard.barSortOrder", "random")],
    ["stacked", { stack_mode: "fill" }, unsupported("dashboard.stackMode", "fill")],
    ["gauge", { gauge_style: "dial" }, unsupported("dashboard.gaugeStyle", "dial")],
    [
      "table",
      { table_footer_calcs: ["sum", "median"] },
      unsupported("dashboard.tableFooterCalcs", "median"),
    ],
    ["pie", { pie_label_content: ["emoji"] }, unsupported("dashboard.pieLabelContent", "emoji")],
    [
      "alert-list",
      { alert_list_state: ["muted"] },
      unsupported("dashboard.alertListState", "muted"),
    ],
  ])("keeps a loaded unknown value of %s %j", (type, config, error) => {
    expect(errorsFor(sqlPanel(type, structuredClone(config)))).toContain(error);
    const panel = sqlPanel(type, structuredClone(config));
    keepLoadedPanelChoices(panel);
    expect(errorsFor(panel)).not.toContain(error);
  });

  it("rejects a list entry or cartesian choice changed after load", () => {
    const table = sqlPanel("table", { table_footer_calcs: ["sum", "median"] });
    keepLoadedPanelChoices(table);
    table.config.table_footer_calcs.push("mode");
    expect(errorsFor(table)).toContain(unsupported("dashboard.tableFooterCalcs", "mode"));
    expect(errorsFor(table)).not.toContain(unsupported("dashboard.tableFooterCalcs", "median"));

    const line = sqlPanel("line", { y_axis_scale: "sqrt" });
    keepLoadedPanelChoices(line);
    line.config.y_axis_scale = "cube";
    expect(errorsFor(line)).toContain(unsupported("dashboard.yAxisScale", "cube"));
  });
});

describe("isUnsupportedPanelChoice", () => {
  it.each([
    [{ type: "state-timeline", config: { state_timeline_display: "grid" } }, true],
    [{ type: "state-timeline", config: { state_timeline_display: "cells" } }, false],
    [{ type: "line", config: { y_axis_log_base: 3 } }, true],
    // A line chart keeps the tooltip mode a state timeline stored; it is not unknown.
    [{ type: "line", config: { tooltip_mode: "all_rows" } }, false],
    [{ type: "state-timeline", config: {} }, false],
  ])("%j -> %s", (panel, expected) => {
    expect(isUnsupportedPanelChoice(panel, Object.keys(panel.config)[0] ?? "x")).toBe(expected);
  });
});

describe("panel config value errors name the setting by its UI label", () => {
  const errorsFor = (type: string, config: any) => {
    const errors: string[] = [];
    validatePanel(
      gt,
      {
        data: {
          type,
          queryType: "sql",
          config,
          queries: [
            { customQuery: true, query: "SELECT 1", fields: { x: [], y: [{ alias: "y" }], z: [] } },
          ],
        },
        layout: { currentQueryIndex: 0 },
      },
      errors,
      false,
      [],
      "dashboard",
      { state: { zoConfig: {} } },
      () => true,
    );
    return errors;
  };
  const unsupported = (label: I18nKey) => () =>
    gt("dashboard.utils.unsupportedConfigValue", { setting: gt(label), value: "x" });
  const notNegative = (label: I18nKey) => () =>
    gt("dashboard.utils.configValueNotNegative", { setting: gt(label) });
  const notNumeric = (label: I18nKey) => () =>
    gt("dashboard.utils.configValueNotNumeric", { setting: gt(label) });
  const unknownField = (label: I18nKey) => () =>
    gt("dashboard.utils.scatterFieldUnknown", { setting: gt(label) });

  it.each([
    ["line", "tooltip_mode", "x", unsupported("dashboard.chartTooltipMode")],
    ["line", "tooltip_sort", "x", unsupported("dashboard.tooltipSort")],
    ["line", "tooltip_time_format", "x", unsupported("dashboard.tooltipTimeFormat")],
    ["line", "y_axis_scale", "x", unsupported("dashboard.yAxisScale")],
    ["line", "line_style", "x", unsupported("dashboard.lineStyle")],
    ["stacked", "stack_mode", "x", unsupported("dashboard.stackMode")],
    ["bar", "sort_order", "x", unsupported("dashboard.barSortOrder")],
    ["metric", "stat_text_mode", "x", unsupported("dashboard.statTextMode")],
    ["gauge", "gauge_style", "x", unsupported("dashboard.gaugeStyle")],
    ["table", "table_density", "x", unsupported("dashboard.tableDensity")],
    ["state-timeline", "state_value_align", "x", unsupported("dashboard.stateValueAlign")],
    ["bar-gauge", "bar_gauge_mode", "x", unsupported("dashboard.barGaugeMode")],
    ["bar-gauge", "bar_gauge_orientation", "x", unsupported("dashboard.barGaugeOrientation")],
    [
      "state-timeline",
      "state_timeline_display",
      "x",
      unsupported("dashboard.stateTimelineDisplay"),
    ],
    ["pie", "sort_order", "x", unsupported("dashboard.pieSortOrder")],
    ["boxplot", "boxplot_whisker", "x", unsupported("dashboard.boxplotWhisker")],
    ["logs", "logs_order", "x", unsupported("dashboard.logsOrder")],
    ["funnel", "funnel_sort", "x", unsupported("dashboard.funnelSort")],
    ["funnel", "funnel_orient", "x", unsupported("dashboard.barGaugeOrientation")],
    ["node-graph", "node_graph_layout", "x", unsupported("dashboard.nodeGraphLayout")],
    ["alert-list", "alert_list_sort", "x", unsupported("dashboard.alertListSort")],
    ["pie", "pie_label_content", ["x"], unsupported("dashboard.pieLabelContent")],
    ["table", "table_footer_calcs", ["x"], unsupported("dashboard.tableFooterCalcs")],
    ["alert-list", "alert_list_state", ["x"], unsupported("dashboard.alertListState")],
    ["line", "connect_nulls_threshold", -1, notNegative("dashboard.connectNullsThreshold")],
    ["bar", "bar_radius", -1, notNegative("dashboard.barRadius")],
    ["gauge", "gauge_neutral", "x", notNumeric("dashboard.gaugeNeutral")],
    [
      "distribution",
      "distribution_bucket_offset",
      "x",
      notNumeric("dashboard.distributionBucketOffset"),
    ],
    ["heatmap", "heatmap_hide_below", "x", notNumeric("dashboard.heatmapHideBelow")],
    ["scatter", "scatter_size_field", "x", unknownField("dashboard.scatterSizeField")],
    ["scatter", "scatter_color_field", "x", unknownField("dashboard.scatterColorField")],
  ])("%s %s", (type, key, value, expected) => {
    const errors = errorsFor(type, { [key]: value });
    expect(errors).toContain(expected());
    expect(errors.join("\n")).not.toContain(key);
  });
});

describe("unsupportedChoiceEdits", () => {
  const dashboard = (...panels: any[]) => ({
    tabs: [{ tabId: "t1", name: "Tab", panels }],
  });
  const panel = (id: string, type: string, config: any) => ({ id, type, title: id, config });
  const opened = dashboard(
    panel("p1", "logs", { logs_order: "sideways" }),
    panel("p2", "gauge", { gauge_style: "arc" }),
  );

  it("passes values the dialog opened with and supported edits", () => {
    expect(unsupportedChoiceEdits(gt, opened, opened)).toEqual([]);
    const edited = dashboard(
      panel("p1", "logs", { logs_order: "sideways" }),
      panel("p2", "gauge", { gauge_style: "circle" }),
    );
    expect(unsupportedChoiceEdits(gt, edited, opened)).toEqual([]);
  });

  it("names the panel and the setting of each typed unsupported value", () => {
    const edited = {
      tabs: [
        { tabId: "t1", name: "Tab", panels: [panel("p1", "logs", { logs_order: "random" })] },
        {
          tabId: "t2",
          name: "Other",
          panels: [
            panel("p2", "gauge", { gauge_style: "dial" }),
            panel("p3", "table", { table_footer_calcs: ["sum", "median"] }),
          ],
        },
      ],
    };
    const prefixed = (id: string, label: I18nKey, value: string) =>
      gt("dashboard.utils.panelErrorPrefix", {
        id,
        error: gt("dashboard.utils.unsupportedConfigValue", { setting: gt(label), value }),
      });
    expect(unsupportedChoiceEdits(gt, edited, opened)).toEqual([
      prefixed("p1", "dashboard.logsOrder", "random"),
      prefixed("p2", "dashboard.gaugeStyle", "dial"),
      prefixed("p3", "dashboard.tableFooterCalcs", "median"),
    ]);
  });

  it("keeps import as lenient as before: validateDashboardJson ignores unknown choices", () => {
    const imported = {
      dashboardId: "d",
      title: "D",
      version: "v3",
      tabs: [
        {
          tabId: "t1",
          name: "Tab",
          panels: [
            {
              ...panel("p1", "gauge", { gauge_style: "dial" }),
              layout: { i: 1, x: 0, y: 0, w: 1, h: 1 },
            },
          ],
        },
      ],
    };
    expect(validateDashboardJson(gt, imported)).toEqual([]);
  });
});
