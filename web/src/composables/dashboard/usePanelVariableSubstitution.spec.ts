import { describe, it, expect, vi } from "vitest";
import { ref } from "vue";
import { SQL_PANEL_ROW_LIMIT, usePanelVariableSubstitution } from "./usePanelVariableSubstitution";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import { computePercentileWindow, defaultPromqlStepSeconds } from "@/utils/metrics/metricDefaults";

// Mock utilities that have heavy dependencies (vuex, services, async parser)
vi.mock("@/utils/query/sqlUtils", () => ({
  addLabelsToSQlQuery: vi.fn(async (query: string) => query),
  getStreamFromQuery: vi.fn(async () => "test_stream"),
}));

vi.mock("@/utils/zincutils", () => ({
  escapeSingleQuotes: vi.fn((s: string) => s.replace(/'/g, "''")),
}));

const log = vi.fn();

const makeStore = () => ({
  state: {
    organizationData: {
      organizationSettings: { scrape_interval: 15 },
    },
  },
});

const makeVariablesData = (values: any[] = []) => ref({ values });

const makePanelSchema = (queries: any[] = [{ query: "" }]) => ref({ queryType: "sql", queries });

const makeChartPanelRef = (offsetWidth = 1000) => ref({ offsetWidth });

const makeComposable = (
  overrides: {
    variablesValues?: any[];
    schemaQueries?: any[];
  } = {},
) => {
  const variablesData = makeVariablesData(overrides.variablesValues ?? []);
  const panelSchema = makePanelSchema(overrides.schemaQueries ?? [{ query: "" }]);
  const chartPanelRef = makeChartPanelRef();
  const store = makeStore();

  return usePanelVariableSubstitution({
    panelSchema,
    variablesData,
    chartPanelRef,
    store,
    log,
  });
};

// ─── areArraysEqual ──────────────────────────────────────────────────────────

describe("areArraysEqual", () => {
  it("returns true for two equal arrays (same order)", () => {
    const { areArraysEqual } = makeComposable();
    expect(areArraysEqual(["a", "b"], ["a", "b"])).toBe(true);
  });

  it("returns true for equal arrays in different order", () => {
    const { areArraysEqual } = makeComposable();
    expect(areArraysEqual(["b", "a"], ["a", "b"])).toBe(true);
  });

  it("returns false when arrays have different lengths", () => {
    const { areArraysEqual } = makeComposable();
    expect(areArraysEqual(["a"], ["a", "b"])).toBe(false);
  });

  it("returns false when arrays have different values", () => {
    const { areArraysEqual } = makeComposable();
    expect(areArraysEqual(["a", "c"], ["a", "b"])).toBe(false);
  });

  it("returns true for two empty arrays", () => {
    const { areArraysEqual } = makeComposable();
    expect(areArraysEqual([], [])).toBe(true);
  });
});

// ─── snapshot getters / updaters ─────────────────────────────────────────────

describe("snapshot getters and updaters", () => {
  it("getCurrentDependentVariablesData returns initial snapshot", () => {
    const varValues = [
      {
        name: "env",
        type: "custom",
        value: "prod",
        isVariablePartialLoaded: true,
      },
    ];
    const variablesData = makeVariablesData(varValues);
    const panelSchema = makePanelSchema([{ query: "SELECT * WHERE env=$env" }]);
    const inst = usePanelVariableSubstitution({
      panelSchema,
      variablesData,
      chartPanelRef: makeChartPanelRef(),
      store: makeStore(),
      log,
    });
    const snapshot = inst.getCurrentDependentVariablesData();
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0].name).toBe("env");
  });

  it("updateCurrentDependentVariablesData replaces the snapshot", () => {
    const inst = makeComposable();
    inst.updateCurrentDependentVariablesData([{ name: "newVar", value: "x" }]);
    expect(inst.getCurrentDependentVariablesData()[0].name).toBe("newVar");
  });

  it("updateCurrentDynamicVariablesData replaces the dynamic snapshot", () => {
    const inst = makeComposable();
    inst.updateCurrentDynamicVariablesData([{ name: "dynVar", value: "y" }]);
    expect(inst.getCurrentDynamicVariablesData()[0].name).toBe("dynVar");
  });
});

// ─── areDynamicVariablesStillLoading ─────────────────────────────────────────

describe("areDynamicVariablesStillLoading", () => {
  it("returns false when no dynamic_filters variables exist", () => {
    const inst = makeComposable({ variablesValues: [] });
    expect(inst.areDynamicVariablesStillLoading()).toBe(false);
  });

  it("returns true when a dynamic_filters variable is loading", () => {
    const inst = makeComposable({
      variablesValues: [{ type: "dynamic_filters", isLoading: true, value: [] }],
    });
    expect(inst.areDynamicVariablesStillLoading()).toBe(true);
  });

  it("returns false when dynamic_filters variable is not loading", () => {
    const inst = makeComposable({
      variablesValues: [
        {
          type: "dynamic_filters",
          isLoading: false,
          isVariableLoadingPending: false,
          value: [{ name: "x", operator: "=", value: "y" }],
        },
      ],
    });
    expect(inst.areDynamicVariablesStillLoading()).toBe(false);
  });
});

// ─── areDependentVariablesStillLoadingWith ────────────────────────────────────

describe("areDependentVariablesStillLoadingWith", () => {
  it("returns false when all variables have been loaded (isVariablePartialLoaded=true)", () => {
    const inst = makeComposable();
    const vars = [{ name: "env", value: "prod", isVariablePartialLoaded: true }];
    expect(inst.areDependentVariablesStillLoadingWith(vars)).toBe(false);
  });

  it("blocks when value is null and variable has never been loaded", () => {
    const inst = makeComposable();
    const vars = [{ name: "env", value: null, isVariablePartialLoaded: false }];
    expect(inst.areDependentVariablesStillLoadingWith(vars)).toBe(true);
  });

  it("does not block when value is null but isVariablePartialLoaded=true", () => {
    const inst = makeComposable();
    const vars = [{ name: "env", value: null, isVariablePartialLoaded: true }];
    expect(inst.areDependentVariablesStillLoadingWith(vars)).toBe(false);
  });

  it("blocks when value is empty array and variable has never been loaded", () => {
    const inst = makeComposable();
    const vars = [{ name: "env", value: [], isVariablePartialLoaded: false }];
    expect(inst.areDependentVariablesStillLoadingWith(vars)).toBe(true);
  });
});

// ─── isAllRegularVariablesValuesSameWith ─────────────────────────────────────

describe("isAllRegularVariablesValuesSameWith", () => {
  it("returns true when scalar variable has same value as snapshot", () => {
    const inst = makeComposable();
    inst.updateCurrentDependentVariablesData([{ name: "env", value: "prod", multiSelect: false }]);
    const newData = [{ name: "env", value: "prod", multiSelect: false }];
    expect(inst.isAllRegularVariablesValuesSameWith(newData)).toBe(true);
  });

  it("returns false when scalar variable value changes", () => {
    const inst = makeComposable();
    inst.updateCurrentDependentVariablesData([{ name: "env", value: "prod", multiSelect: false }]);
    const newData = [{ name: "env", value: "staging", multiSelect: false }];
    expect(inst.isAllRegularVariablesValuesSameWith(newData)).toBe(false);
  });

  it("returns true when multiSelect variable has same values", () => {
    const inst = makeComposable();
    inst.updateCurrentDependentVariablesData([
      { name: "env", value: ["prod", "staging"], multiSelect: true },
    ]);
    const newData = [{ name: "env", value: ["staging", "prod"], multiSelect: true }];
    expect(inst.isAllRegularVariablesValuesSameWith(newData)).toBe(true);
  });

  it("returns false when multiSelect variable values differ", () => {
    const inst = makeComposable();
    inst.updateCurrentDependentVariablesData([{ name: "env", value: ["prod"], multiSelect: true }]);
    const newData = [{ name: "env", value: ["prod", "dev"], multiSelect: true }];
    expect(inst.isAllRegularVariablesValuesSameWith(newData)).toBe(false);
  });
});

// ─── isAllDynamicVariablesValuesSameWith ─────────────────────────────────────

describe("isAllDynamicVariablesValuesSameWith", () => {
  it("returns true when dynamic variables are unchanged", () => {
    const inst = makeComposable();
    inst.updateCurrentDynamicVariablesData([{ name: "k", value: "v", operator: "=" }]);
    const newData = [{ name: "k", value: "v", operator: "=" }];
    expect(inst.isAllDynamicVariablesValuesSameWith(newData)).toBe(true);
  });

  it("returns false when dynamic variable value changes", () => {
    const inst = makeComposable();
    inst.updateCurrentDynamicVariablesData([{ name: "k", value: "v1", operator: "=" }]);
    const newData = [{ name: "k", value: "v2", operator: "=" }];
    expect(inst.isAllDynamicVariablesValuesSameWith(newData)).toBe(false);
  });

  it("returns false when operator changes", () => {
    const inst = makeComposable();
    inst.updateCurrentDynamicVariablesData([{ name: "k", value: "v", operator: "=" }]);
    const newData = [{ name: "k", value: "v", operator: "!=" }];
    expect(inst.isAllDynamicVariablesValuesSameWith(newData)).toBe(false);
  });
});

// ─── replaceQueryValue ────────────────────────────────────────────────────────

describe("replaceQueryValue", () => {
  const makeInstWithVar = (varName: string, varValue: any, multiSelect = false) => {
    const varValues = [
      {
        name: varName,
        type: "custom",
        value: varValue,
        multiSelect,
        escapeSingleQuotes: false,
        isVariablePartialLoaded: true,
      },
    ];
    const schemaQueries = [{ query: `SELECT * WHERE ${varName}=$${varName}` }];
    const variablesData = makeVariablesData(varValues);
    const panelSchema = makePanelSchema(schemaQueries);
    const inst = usePanelVariableSubstitution({
      panelSchema,
      variablesData,
      chartPanelRef: makeChartPanelRef(),
      store: makeStore(),
      log,
    });
    // Initialise snapshot (it's set at construction time)
    return inst;
  };

  it("replaces fixed variable __interval in query", () => {
    const inst = makeComposable();
    const { query } = inst.replaceQueryValue(
      "rate(metric[$__interval])",
      0,
      300_000_000, // 300ms range in microseconds
      "promql",
    );
    // __interval = 300_000_000 / 1000 / 1000 = 300 (ms), formatInterval(300) → 200ms bucket
    expect(query).toContain("200ms");
  });

  it("replaces fixed variable $__interval_ms", () => {
    const inst = makeComposable();
    const { query } = inst.replaceQueryValue(
      "SELECT * WHERE ts > $__interval_ms",
      0,
      300_000_000,
      "sql",
    );
    expect(query).not.toContain("$__interval_ms");
  });

  it("includes metadata entry for substituted fixed variable", () => {
    const inst = makeComposable();
    const { metadata } = inst.replaceQueryValue(
      "SELECT * WHERE interval=$__interval",
      0,
      300_000_000,
      "sql",
    );
    const entry = metadata.find((m: any) => m.name === "__interval");
    expect(entry).toBeDefined();
    expect(entry.type).toBe("fixed");
  });

  it("replaces a scalar variable in the query", () => {
    const inst = makeInstWithVar("env", "prod");
    const { query } = inst.replaceQueryValue("SELECT * WHERE env=$env", 0, 300_000_000, "sql");
    expect(query).toContain("prod");
    expect(query).not.toContain("$env");
  });

  it("replaces a multi-select variable using sql mode (comma-separated quoted values)", () => {
    const inst = makeInstWithVar("env", ["prod", "staging"], true);
    const { query } = inst.replaceQueryValue("SELECT * WHERE env IN ($env)", 0, 300_000_000, "sql");
    expect(query).toContain("'prod'");
    expect(query).toContain("'staging'");
  });

  // Regression: escaping must apply regardless of the variable's own
  // escapeSingleQuotes flag (makeInstWithVar sets it to false above) — the
  // substitution now always doubles an embedded single quote.
  it("escapes an embedded single quote in a scalar variable even when escapeSingleQuotes is false", () => {
    const inst = makeInstWithVar("city", "O'Hare");
    const { query } = inst.replaceQueryValue("SELECT * WHERE city='$city'", 0, 300_000_000, "sql");
    expect(query).toContain("city='O''Hare'");
  });

  it("escapes an embedded single quote in each multi-select value", () => {
    const inst = makeInstWithVar("city", ["O'Hare", "plain"], true);
    const { query } = inst.replaceQueryValue(
      "SELECT * WHERE city IN ($city)",
      0,
      300_000_000,
      "sql",
    );
    expect(query).toContain("'O''Hare'");
    expect(query).toContain("'plain'");
  });

  // `=~"$host_name"` is a regex alternation, so a comma join would match nothing —
  // this is what keeps the host_metrics dashboard working for 2+ selected hosts.
  it("pipe-joins a multi-select variable for promql regex matching", () => {
    const inst = makeInstWithVar("host_name", ["web-01", "web-02"], true);
    const { query } = inst.replaceQueryValue(
      'system_cpu_time{host_name=~"$host_name"}',
      0,
      300_000_000,
      "promql",
    );
    expect(query).toBe('system_cpu_time{host_name=~"web-01|web-02"}');
  });

  it("pipe-joins the ${var} and :pipe spellings identically for promql", () => {
    const inst = makeInstWithVar("host_name", ["web-01", "web-02"], true);
    const run = (q: string) => inst.replaceQueryValue(q, 0, 300_000_000, "promql").query;
    expect(run('x{h=~"${host_name}"}')).toBe('x{h=~"web-01|web-02"}');
    expect(run('x{h=~"${host_name:pipe}"}')).toBe('x{h=~"web-01|web-02"}');
  });

  describe("promql string escaping", () => {
    const run = (
      vars: {
        name: string;
        value: string | (string | null)[];
        type?: string;
        customMultiSelectValue?: string[];
      }[],
      query: string,
    ) =>
      makeComposable({
        variablesValues: vars.map(
          ({ name, value, type = "query_values", customMultiSelectValue }) => ({
            name,
            type,
            value,
            customMultiSelectValue,
            multiSelect: Array.isArray(value),
            isVariablePartialLoaded: true,
          }),
        ),
        schemaQueries: [{ query }],
      }).replaceQueryValue(query, 0, 300_000_000, "promql");
    const promql = (value: string | (string | null)[], query: string, type?: string) =>
      run([{ name: "v", value, type }], query).query;

    it.each([
      ["o'neil", "o'neil"],
      ['a"b', 'a\\"b'],
      ["a\\b", "a\\\\b"],
      ["a\nb", "a\\nb"],
    ])("escapes scalar %s as %s inside a double-quoted matcher", (value, expected) => {
      expect(promql(value, 'm{l="$v"}')).toBe(`m{l="${expected}"}`);
    });

    it.each([
      [["a.b"], "a\\\\.b"],
      [["a|b"], "a\\\\|b"],
      [["f(x)"], "f\\\\(x\\\\)"],
      [["a.b", "c"], "a\\\\.b|c"],
    ])("regex-escapes multi-select %j as %s", (value, expected) => {
      expect(promql(value, 'm{l=~"$v"}')).toBe(`m{l=~"${expected}"}`);
    });

    it("regex-escapes a multi-select after !~ and spaced =~ matchers", () => {
      expect(promql(["a.b"], 'm{l!~"$v"}')).toBe('m{l!~"a\\\\.b"}');
      expect(promql(["a.b"], 'm{l =~ "${v}"}')).toBe('m{l =~ "a\\\\.b"}');
    });

    it("regex-escapes a variable that is not first in the alternation", () => {
      expect(promql(["a.b"], 'm{l=~"x|$v"}')).toBe('m{l=~"x|a\\\\.b"}');
      const both = [
        { name: "a", value: ["a.b"] },
        { name: "b", value: ["c(d)"] },
      ];
      expect(run(both, 'm{l=~"$a|$b"}').query).toBe('m{l=~"a\\\\.b|c\\\\(d\\\\)"}');
    });

    it("regex-escapes a single-select data value like a multi-select one", () => {
      expect(promql("a.b", 'm{l=~"$v"}')).toBe('m{l=~"a\\\\.b"}');
    });

    it.each(["custom", "constant", "textbox"])(
      "keeps %s values as regex in a regex matcher",
      (type) => {
        expect(promql([".*", "api-.*"], 'm{l=~"$v"}', type)).toBe('m{l=~".*|api-.*"}');
        expect(promql("api-.*", 'm{l=~"$v"}', type)).toBe('m{l=~"api-.*"}');
      },
    );

    it("only string-escapes a multi-select in an = matcher so IP values keep matching", () => {
      expect(promql(["10.0.0.1:9100", 'a"b'], 'm{instance="$v"}')).toBe(
        'm{instance="10.0.0.1:9100|a\\"b"}',
      );
    });

    it("escapes a single-quoted string for its own quote", () => {
      expect(promql(["o'neil", 'a"b', "c.d"], "m{l=~'$v'}")).toBe("m{l=~'o\\'neil|a\"b|c\\\\.d'}");
      expect(promql("o'neil", "m{l='$v'}")).toBe("m{l='o\\'neil'}");
    });

    it("skips string escapes in a backtick string and outside any string", () => {
      expect(promql(['a"b', "c.d"], "m{l=~`$v`}")).toBe('m{l=~`a"b|c\\.d`}');
      expect(promql(["c.d"], "m{l=`$v`}")).toBe("m{l=`c.d`}");
      expect(promql("5", "topk($v, m)")).toBe("topk(5, m)");
    });

    it("keeps a data variable's custom defaults as regex", () => {
      const vars = [
        { name: "v", value: [".*", "prod-.*", "a.b"], customMultiSelectValue: [".*", "prod-.*"] },
      ];
      expect(run(vars, 'm{l=~"$v"}').query).toBe('m{l=~".*|prod-.*|a\\\\.b"}');
    });

    it("ignores quotes inside a # comment", () => {
      expect(promql('a"b', '# don\'t\nm{l="$v"}')).toBe('# don\'t\nm{l="a\\"b"}');
    });

    it("joins a null multi-select entry as an empty string", () => {
      expect(promql(["a", null], 'm{l=~"$v"}')).toBe('m{l=~"a|"}');
    });

    it("leaves the select-all sentinel untouched in a multi-select", () => {
      expect(promql([SELECT_ALL_VALUE], 'm{l=~"$v"}')).toBe(`m{l=~"${SELECT_ALL_VALUE}"}`);
    });

    it("escapes each value of the doublequote format", () => {
      expect(promql(['a"b', "o'neil"], "m{l=~${v:doublequote}}")).toBe('m{l=~"a\\"b","o\'neil"}');
    });

    it("reports the raw joined values in the variable metadata", () => {
      const { metadata } = run([{ name: "v", value: ["a.b", 'c"d'] }], 'm{l=~"$v"}');
      expect(metadata.find((m: { name: string }) => m.name === "v").value).toBe('a.b|c"d');
    });

    it("keeps sql single-quote doubling for a scalar", () => {
      const inst = makeInstWithVar("v", "o'neil");
      expect(inst.replaceQueryValue("SELECT * WHERE l='$v'", 0, 300_000_000, "sql").query).toBe(
        "SELECT * WHERE l='o''neil'",
      );
    });

    it("keeps sql multi-select values unescaped for regex", () => {
      const inst = makeInstWithVar("v", ["a.b"], true);
      expect(inst.replaceQueryValue("SELECT * WHERE l IN ($v)", 0, 300_000_000, "sql").query).toBe(
        "SELECT * WHERE l IN ('a.b')",
      );
    });
  });

  it("uses SELECT_ALL_VALUE (*) for null scalar variable value", () => {
    const varValues = [
      {
        name: "env",
        type: "custom",
        value: null,
        multiSelect: false,
        escapeSingleQuotes: false,
        isVariablePartialLoaded: true,
      },
    ];
    const schemaQueries = [{ query: "SELECT * WHERE env=$env" }];
    const variablesData = makeVariablesData(varValues);
    const panelSchema = makePanelSchema(schemaQueries);
    const inst = usePanelVariableSubstitution({
      panelSchema,
      variablesData,
      chartPanelRef: makeChartPanelRef(),
      store: makeStore(),
      log,
    });
    const { query } = inst.replaceQueryValue("SELECT * WHERE env=$env", 0, 300_000_000, "sql");
    expect(query).toContain("_o2_all_");
  });

  it("replaces ${VAR_NAME} bracket syntax", () => {
    const inst = makeInstWithVar("region", "us-east");
    const { query } = inst.replaceQueryValue(
      "SELECT * WHERE region=${region}",
      0,
      300_000_000,
      "sql",
    );
    expect(query).not.toContain("${region}");
    expect(query).toContain("us-east");
  });

  it("resolves $__range_s and $__range_ms instead of suffixing $__range", () => {
    const inst = makeComposable();
    const { query } = inst.replaceQueryValue(
      "[$__range] [$__range_s] [$__range_ms]",
      0,
      900_000_000,
      "promql",
    );
    expect(query).toBe("[15m] [900] [900000]");
  });

  describe("variables sharing a name prefix", () => {
    const traceVars = [
      { name: "traceid", type: "textbox", value: "abc123", escapeSingleQuotes: false },
      { name: "traceid_sql", type: "textbox", value: "xyz789", escapeSingleQuotes: false },
    ];

    const makeInst = (values: any[], query: string) =>
      usePanelVariableSubstitution({
        panelSchema: makePanelSchema([{ query }]),
        variablesData: makeVariablesData(values),
        chartPanelRef: makeChartPanelRef(),
        store: makeStore(),
        log,
      });

    it.each([
      ["shorter name defined first", traceVars],
      ["longer name defined first", [...traceVars].reverse()],
    ])("resolves each name to its own value (%s)", (_, values) => {
      const q = "WHERE a = '$traceid_sql' AND b = '$traceid' AND c = '${traceid_sql}'";
      const { query } = makeInst(values, q).replaceQueryValue(q, 0, 300_000_000, "sql");
      expect(query).toBe("WHERE a = 'xyz789' AND b = 'abc123' AND c = 'xyz789'");
    });

    it("does not make a panel using only $traceid_sql depend on traceid", () => {
      const inst = makeInst(traceVars, "WHERE a = '$traceid_sql'");
      expect(inst.getDependentVariablesData()?.map((v: any) => v.name)).toEqual(["traceid_sql"]);
      expect(inst.getCurrentDependentVariablesData().map((v: any) => v.name)).toEqual([
        "traceid_sql",
      ]);
    });

    it("reports metadata only for the variable actually used", () => {
      const q = "WHERE a = '$traceid_sql'";
      const { metadata } = makeInst(traceVars, q).replaceQueryValue(q, 0, 300_000_000, "sql");
      expect(metadata.filter((m: any) => m.type === "variable")).toEqual([
        { type: "variable", name: "traceid_sql", value: "xyz789" },
      ]);
    });

    it("still appends a literal suffix when no longer variable name matches", () => {
      const q = "WHERE svc = '$env-api' AND region = '$env_west'";
      const inst = makeInst(
        [{ name: "env", type: "textbox", value: "prod", escapeSingleQuotes: false }],
        q,
      );
      expect(inst.getDependentVariablesData()?.map((v: any) => v.name)).toEqual(["env"]);
      expect(inst.replaceQueryValue(q, 0, 300_000_000, "sql").query).toBe(
        "WHERE svc = 'prod-api' AND region = 'prod_west'",
      );
    });

    it("does not substitute placeholders found inside a variable value", () => {
      const q = "WHERE a = '$traceid' AND b = '$traceid_sql'";
      const values = [
        { name: "traceid", type: "textbox", value: "$traceid_sql", escapeSingleQuotes: false },
        { name: "traceid_sql", type: "textbox", value: "xyz789", escapeSingleQuotes: false },
      ];
      const { query } = makeInst(values, q).replaceQueryValue(q, 0, 300_000_000, "sql");
      expect(query).toBe("WHERE a = '$traceid_sql' AND b = 'xyz789'");
    });
  });
});

// ─── date variables ───────────────────────────────────────────────────────────

describe("replaceQueryValue with date variables", () => {
  const dateVar = (extra: Record<string, unknown> = {}) => ({
    name: "d",
    type: "date",
    value: "2026-03-08",
    isVariablePartialLoaded: true,
    ...extra,
  });
  const run = (q: string, values: any[]) =>
    usePanelVariableSubstitution({
      panelSchema: makePanelSchema([{ query: q }]),
      variablesData: makeVariablesData(values),
      chartPanelRef: makeChartPanelRef(),
      store: makeStore(),
      log,
    }).replaceQueryValue(q, 0, 300_000_000, "sql").query;

  it("prints the epoch in microseconds for ${d:epochus}", () => {
    expect(run("WHERE _timestamp >= ${d:epochus}", [dateVar()])).toBe(
      "WHERE _timestamp >= 1772928000000000",
    );
  });

  it("prints 00:00 UTC of the day for ${d:epoch} and ${d:epochms}", () => {
    expect(run("WHERE a >= ${d:epoch} AND b >= ${d:epochms}", [dateVar()])).toBe(
      "WHERE a >= 1772928000 AND b >= 1772928000000",
    );
  });

  it("uses the variable's dateFormat for a bare $d", () => {
    expect(run("WHERE day = '$d'", [dateVar({ dateFormat: "dmy" })])).toBe(
      "WHERE day = '08/03/2026'",
    );
    expect(run("WHERE day = '$d'", [dateVar({ dateFormat: "epoch" })])).toBe(
      "WHERE day = '1772928000'",
    );
  });

  it("lets the placeholder override the variable's dateFormat", () => {
    expect(run("{{d:mdy}} ${d}", [dateVar({ dateFormat: "dmy" })])).toBe("03/08/2026 08/03/2026");
  });

  it("formats with the default before a list format, which is a no-op on a scalar", () => {
    expect(run("${d:csv} ${d:singlequote}", [dateVar({ dateFormat: "dmy" })])).toBe(
      "08/03/2026 08/03/2026",
    );
  });

  it("defaults to iso when the variable has no dateFormat", () => {
    expect(run("$d", [dateVar()])).toBe("2026-03-08");
  });

  it("ignores a date format on a non-date variable", () => {
    expect(run("${t:epochus} ${t:dmy}", [{ ...dateVar({ name: "t", type: "textbox" }) }])).toBe(
      "2026-03-08 2026-03-08",
    );
  });

  it("renders an empty or malformed date value as before", () => {
    expect(run("[${d:epoch}]", [dateVar({ value: "" })])).toBe("[]");
    expect(run("[${d:epoch}]", [dateVar({ value: "2026-02-30" })])).toBe("[2026-02-30]");
    expect(run("[${d:epoch}]", [dateVar({ value: null })])).toBe(`[${SELECT_ALL_VALUE}]`);
  });
});

// ─── ifPanelVariablesCompletedLoading ─────────────────────────────────────────

describe("ifPanelVariablesCompletedLoading", () => {
  it("returns true when there are no variables", () => {
    const inst = makeComposable({ variablesValues: [] });
    expect(inst.ifPanelVariablesCompletedLoading()).toBe(true);
  });

  it("returns false when a dynamic variable is still loading", () => {
    const inst = makeComposable({
      variablesValues: [{ type: "dynamic_filters", isLoading: true, value: [] }],
    });
    expect(inst.ifPanelVariablesCompletedLoading()).toBe(false);
  });

  it("returns false when a dependent variable has not finished loading", () => {
    const varValues = [
      {
        name: "env",
        type: "custom",
        value: null,
        isVariablePartialLoaded: false,
      },
    ];
    const schemaQueries = [{ query: "SELECT * WHERE $env" }];
    const variablesData = makeVariablesData(varValues);
    const panelSchema = makePanelSchema(schemaQueries);
    const inst = usePanelVariableSubstitution({
      panelSchema,
      variablesData,
      chartPanelRef: makeChartPanelRef(),
      store: makeStore(),
      log,
    });
    expect(inst.ifPanelVariablesCompletedLoading()).toBe(false);
  });
});

// ─── variablesDataUpdated ─────────────────────────────────────────────────────

describe("variablesDataUpdated", () => {
  it("returns false when dynamic variables are still loading", () => {
    const inst = makeComposable({
      variablesValues: [{ type: "dynamic_filters", isLoading: true, value: [] }],
    });
    expect(inst.variablesDataUpdated()).toBe(false);
  });

  it("returns true when no variables exist (no waiting needed)", () => {
    const inst = makeComposable({ variablesValues: [] });
    expect(inst.variablesDataUpdated()).toBe(true);
  });

  it("returns false when scalar regular variable has same value as snapshot", () => {
    const varValues = [
      {
        name: "env",
        type: "custom",
        value: "prod",
        multiSelect: false,
        isVariablePartialLoaded: true,
      },
    ];
    const schemaQueries = [{ query: "SELECT * WHERE $env" }];
    const variablesData = makeVariablesData(varValues);
    const panelSchema = makePanelSchema(schemaQueries);
    const inst = usePanelVariableSubstitution({
      panelSchema,
      variablesData,
      chartPanelRef: makeChartPanelRef(),
      store: makeStore(),
      log,
    });
    // snapshot is initialized at construction — same value → no update
    expect(inst.variablesDataUpdated()).toBe(false);
  });
});

// ─── applyDynamicVariables ────────────────────────────────────────────────────

describe("applyDynamicVariables", () => {
  it("returns unchanged query when no dynamic_filters variables exist", async () => {
    const inst = makeComposable({ variablesValues: [] });
    const { query } = await inst.applyDynamicVariables("SELECT * FROM logs", "sql");
    expect(query).toBe("SELECT * FROM logs");
  });

  it("applies promql label injection for promql query type", async () => {
    const inst = makeComposable({
      variablesValues: [
        {
          type: "dynamic_filters",
          isLoading: false,
          isVariableLoadingPending: false,
          value: [{ name: "env", operator: "=", value: "prod" }],
        },
      ],
    });
    const { query } = await inst.applyDynamicVariables("rate(metric[5m])", "promql");
    // addLabelToPromQlQuery mock appends {env="prod"}
    expect(query).toContain("env");
  });

  it("accumulates metadata entries for each dynamic variable", async () => {
    const inst = makeComposable({
      variablesValues: [
        {
          type: "dynamic_filters",
          isLoading: false,
          isVariableLoadingPending: false,
          value: [
            { name: "env", operator: "=", value: "prod" },
            { name: "region", operator: "!=", value: "us-west" },
          ],
        },
      ],
    });
    const { metadata } = await inst.applyDynamicVariables("rate(metric[5m])", "promql");
    expect(metadata).toHaveLength(2);
    expect(metadata.map((m: any) => m.name)).toContain("env");
    expect(metadata.map((m: any) => m.name)).toContain("region");
  });
});

/**
 * `$__percentile_interval` is the `quantile_over_time` counterpart to
 * `$__rate_interval`. It exists because the rate window — sized for rate()'s
 * two-sample need — left a quantile with so few samples that p90 and p99
 * interpolated between the same top pair and drew as one line.
 */
describe("$__percentile_interval", () => {
  // 1h in MICROSECONDS: the substitution reads these as µs (see __range_seconds).
  const HOUR_US = 3_600_000_000;
  const substitute = (query: string) => {
    const { replaceQueryValue } = makeComposable();
    // Returns { query, metadata } — the substituted text is `.query`.
    return replaceQueryValue(query, 0, HOUR_US, "promql").query as string;
  };

  it("resolves to at least MIN_PERCENTILE_SAMPLES x the scrape interval", () => {
    const out = substitute("quantile_over_time(0.99, up[$__percentile_interval])");
    expect(out).not.toContain("$__percentile_interval");

    const seconds = [...out.matchAll(/(\d+)([hms])/g)].reduce(
      (acc, m) => acc + Number(m[1]) * { h: 3600, m: 60, s: 1 }[m[2] as "h"],
      0,
    );
    // makeStore declares a 15s scrape, so the floor is 20 x 15s = 300s.
    expect(seconds).toBeGreaterThanOrEqual(300);
  });

  it("is wider than $__rate_interval — the whole point of a separate variable", () => {
    const asSeconds = (out: string) =>
      [...out.matchAll(/(\d+)([hms])/g)].reduce(
        (acc, m) => acc + Number(m[1]) * { h: 3600, m: 60, s: 1 }[m[2] as "h"],
        0,
      );
    expect(asSeconds(substitute("up[$__percentile_interval]"))).toBeGreaterThan(
      asSeconds(substitute("up[$__rate_interval]")),
    );
  });

  it("does not collide with $__interval or $__rate_interval in one query", () => {
    // Naive replaceAll over overlapping names is how this class of bug happens.
    const out = substitute("a[$__interval] b[$__rate_interval] c[$__percentile_interval]");
    expect(out).not.toContain("$__");
    expect(out).not.toContain("percentile");
  });

  /**
   * The explorer card executes its own preview and computes a concrete window;
   * the panel resolves this variable. If the two disagree, clicking a card
   * re-smooths the metric and the chart visibly changes for no reason — the
   * exact failure `computeRateWindow`'s doc warns about. The panel initially
   * shipped without the range/4 cap and gave 5m where the card gave 3m45s.
   */
  it("agrees with the card's computePercentileWindow at short ranges", () => {
    const { replaceQueryValue } = makeComposable();
    for (const rangeSeconds of [900, 3600, 21600]) {
      const panel = String(
        replaceQueryValue("x[$__percentile_interval]", 0, rangeSeconds * 1_000_000, "promql").query,
      ).replace(/^x\[|\]$/g, "");
      expect(panel, `range=${rangeSeconds}s`).toBe(computePercentileWindow(rangeSeconds, 120, 15));
    }
  });

  it("caps at a quarter of the range, like the card does", () => {
    const { replaceQueryValue } = makeComposable();
    // 15m: the uncapped target (20 x 15s = 5m) is a THIRD of the view.
    const panel = String(
      replaceQueryValue("x[$__percentile_interval]", 0, 900 * 1_000_000, "promql").query,
    );
    expect(panel).toBe("x[3m45s]");
  });

  it("still emits a parseable duration when the range is not finite", () => {
    // formatRateInterval(NaN) is "", which would emit the unparseable `x[]`.
    const { replaceQueryValue } = makeComposable();
    for (const end of [NaN, undefined as any]) {
      const out = String(replaceQueryValue("x[$__percentile_interval]", 0, end, "promql").query);
      expect(out, `end=${end}`).toMatch(/^x\[\d+[dhms]/);
    }
  });

  it("supports the ${...} and {{...}} spellings the other fixed variables do", () => {
    for (const q of ["up[${__percentile_interval}]", "up[{{__percentile_interval}}]"]) {
      expect(substitute(q)).not.toContain("__percentile_interval");
    }
  });
});

describe("query variable 'All'", () => {
  const makeWithVariable = (variable: any, query = "SELECT * FROM t WHERE svc IN ($svc)") => {
    const variablesData = makeVariablesData([
      { name: "svc", multiSelect: true, isVariablePartialLoaded: true, ...variable },
    ]);
    const inst = usePanelVariableSubstitution({
      panelSchema: makePanelSchema([{ query }]),
      variablesData,
      chartPanelRef: makeChartPanelRef(),
      store: makeStore(),
      log,
    });
    return { inst, variablesData };
  };
  const options = [
    { label: "Checkout", value: "checkout" },
    { label: "Payments", value: "payments" },
  ];
  const customQuery = { type: "query_values", query_data: { query: "SELECT 1" } };

  it("sends the listed option values instead of the placeholder", () => {
    const { inst } = makeWithVariable({ ...customQuery, value: ["_o2_all_"], options });
    expect(inst.replaceQueryValue("SELECT * FROM t WHERE svc IN ($svc)", 0, 1, "sql").query).toBe(
      "SELECT * FROM t WHERE svc IN ('checkout','payments')",
    );
    expect(inst.replaceQueryValue('up{svc=~"$svc"}', 0, 1, "promql").query).toBe(
      'up{svc=~"checkout|payments"}',
    );
  });

  it("matches values with regex characters literally in a PromQL regex matcher", () => {
    const paths = [
      { label: "GET /a(1)", value: "GET /a(1)" },
      { label: "/b", value: "/b" },
    ];
    const { inst } = makeWithVariable({ ...customQuery, value: ["_o2_all_"], options: paths });
    expect(inst.replaceQueryValue('up{path=~"$svc"}', 0, 1, "promql").query).toBe(
      String.raw`up{path=~"GET /a\\(1\\)|/b"}`,
    );
    expect(inst.replaceQueryValue("SELECT * FROM t WHERE p IN ($svc)", 0, 1, "sql").query).toBe(
      "SELECT * FROM t WHERE p IN ('GET /a(1)','/b')",
    );
  });

  it("escapes a picked query value only as far as its PromQL position needs", () => {
    const { inst } = makeWithVariable({
      ...customQuery,
      multiSelect: false,
      value: 'a.b"c',
      options: [{ label: 'a.b"c', value: 'a.b"c' }],
    });
    const run = (q: string) => inst.replaceQueryValue(q, 0, 1, "promql").query;
    expect(run('up{p=~"$svc"}')).toBe(String.raw`up{p=~"a\\.b\"c"}`);
    expect(run('up{p="$svc"}')).toBe(String.raw`up{p="a.b\"c"}`);
  });

  it("leaves other variables' PromQL values as written, so a regex value still works", () => {
    const { inst } = makeWithVariable({
      type: "custom",
      value: ["api-.*", "web"],
      options: [],
    });
    expect(inst.replaceQueryValue('up{svc=~"$svc"}', 0, 1, "promql").query).toBe(
      'up{svc=~"api-.*|web"}',
    );
  });

  it("filters to nothing, never to everything, when the loaded list is empty", () => {
    const { inst } = makeWithVariable({ ...customQuery, value: ["_o2_all_"], options: [] });
    expect(inst.replaceQueryValue("SELECT * FROM t WHERE svc IN ($svc)", 0, 1, "sql").query).toBe(
      "SELECT * FROM t WHERE svc IN ('_o2_no_values_')",
    );
    expect(inst.replaceQueryValue('up{svc=~"$svc"}', 0, 1, "promql").query).toBe(
      'up{svc=~"_o2_no_values_"}',
    );
  });

  it("re-runs the panel when an empty list behind 'All' fills in", () => {
    const { inst, variablesData } = makeWithVariable({
      ...customQuery,
      value: ["_o2_all_"],
      options: [],
    });
    expect(inst.variablesDataUpdated()).toBe(false);
    variablesData.value.values[0].options = options;
    expect(inst.variablesDataUpdated()).toBe(true);
  });

  it("keeps the placeholder for query_values variables", () => {
    const { inst } = makeWithVariable({ type: "query_values", value: ["_o2_all_"], options });
    expect(inst.replaceQueryValue("SELECT * FROM t WHERE svc IN ($svc)", 0, 1, "sql").query).toBe(
      "SELECT * FROM t WHERE svc IN ('_o2_all_')",
    );
  });

  it("holds the panel until the options behind 'All' have loaded", () => {
    const { inst, variablesData } = makeWithVariable({
      ...customQuery,
      value: ["_o2_all_"],
      options: [],
      isVariablePartialLoaded: false,
    });
    expect(inst.ifPanelVariablesCompletedLoading()).toBe(false);
    variablesData.value.values[0].isVariablePartialLoaded = true;
    variablesData.value.values[0].options = options;
    expect(inst.ifPanelVariablesCompletedLoading()).toBe(true);
  });

  it("re-runs the panel when the options behind 'All' change", () => {
    const { inst, variablesData } = makeWithVariable({
      ...customQuery,
      value: ["_o2_all_"],
      options,
    });
    expect(inst.variablesDataUpdated()).toBe(false);
    variablesData.value.values[0].options = [options[0]];
    expect(inst.variablesDataUpdated()).toBe(true);
  });
});

describe("$__interval row cap", () => {
  const SIX_HOURS_US = 6 * 60 * 60 * 1_000_000;

  const intervalFor = (width: number, rangeUs: number, queryType = "sql") => {
    const inst = usePanelVariableSubstitution({
      panelSchema: makePanelSchema(),
      variablesData: makeVariablesData(),
      chartPanelRef: makeChartPanelRef(width),
      store: makeStore(),
      log,
    });
    const { query } = inst.replaceQueryValue(
      "$__interval|$__interval_ms|$__rate_interval",
      0,
      rangeUs,
      queryType,
    );
    const [interval, intervalMs, rateInterval] = String(query).split("|");
    return { interval, intervalMs, rateInterval };
  };

  it("keeps a 6h range on a 1500px panel within the row cap", () => {
    const { interval, intervalMs } = intervalFor(1500, SIX_HOURS_US);
    const ms = Number(intervalMs.replace("ms", ""));
    expect(ms).toBeGreaterThanOrEqual(22_000);
    expect(Math.ceil(SIX_HOURS_US / 1000 / ms) + 1).toBeLessThanOrEqual(SQL_PANEL_ROW_LIMIT);
    expect(interval).toBe("30s");
  });

  it("derives $__interval_ms and $__rate_interval from the capped interval", () => {
    const { intervalMs, rateInterval } = intervalFor(1500, SIX_HOURS_US);
    expect(intervalMs).toBe("30000ms");
    expect(rateInterval).toBe("1m");
  });

  it("does not round a 1000px panel down past the cap", () => {
    // 6h / 1000 px = 21.6s, which nearest-rounds down to 20s and 1080 buckets
    const { interval } = intervalFor(1000, SIX_HOURS_US);
    expect(interval).toBe("30s");
  });

  it("uses the server row cap from the config when it is set", () => {
    const inst = usePanelVariableSubstitution({
      panelSchema: makePanelSchema(),
      variablesData: makeVariablesData(),
      chartPanelRef: makeChartPanelRef(1500),
      store: { state: { ...makeStore().state, zoConfig: { query_default_limit: 500 } } },
      log,
    });
    const { query } = inst.replaceQueryValue("$__interval_ms", 0, SIX_HOURS_US, "sql");
    const ms = Number(String(query).replace("ms", ""));
    expect(Math.ceil(SIX_HOURS_US / 1000 / ms) + 1).toBeLessThanOrEqual(500);
  });

  it("falls back to the default cap when the configured cap is 1", () => {
    const inst = usePanelVariableSubstitution({
      panelSchema: makePanelSchema(),
      variablesData: makeVariablesData(),
      chartPanelRef: makeChartPanelRef(1500),
      store: { state: { ...makeStore().state, zoConfig: { query_default_limit: 1 } } },
      log,
    });
    const { query } = inst.replaceQueryValue("$__interval|$__interval_ms", 0, SIX_HOURS_US, "sql");
    expect(query).toBe("30s|30000ms");
  });

  it("leaves small panels unchanged", () => {
    expect(intervalFor(400, SIX_HOURS_US).interval).toBe("1m");
    expect(intervalFor(300, 300_000_000).interval).toBe("1s");
  });

  it("caps across very wide panels and long ranges", () => {
    for (const width of [1200, 2000, 4000, 8000]) {
      for (const hours of [1, 6, 24, 24 * 7, 24 * 30]) {
        const rangeUs = hours * 60 * 60 * 1_000_000;
        const ms = Number(intervalFor(width, rangeUs).intervalMs.replace("ms", ""));
        expect(Math.ceil(rangeUs / 1000 / ms) + 1).toBeLessThanOrEqual(SQL_PANEL_ROW_LIMIT);
      }
    }
  });

  it("leaves PromQL intervals sized to the panel width", () => {
    expect(intervalFor(1500, SIX_HOURS_US, "promql").interval).toBe("15s");
  });
});

describe("the PromQL rate window derived from the step", () => {
  const WEEK_US = 7 * 24 * 60 * 60 * 1_000_000;

  const intervalsFor = (width: number, rangeUs: number, stepSeconds?: number) => {
    const inst = usePanelVariableSubstitution({
      panelSchema: makePanelSchema(),
      variablesData: makeVariablesData(),
      chartPanelRef: makeChartPanelRef(width),
      store: makeStore(),
      log,
    });
    const { query } = inst.replaceQueryValue(
      "$__interval|$__interval_ms|$__rate_interval",
      0,
      rangeUs,
      "promql",
      stepSeconds,
    );
    return String(query);
  };

  it("keeps the 4 x scrape floor when the step is short", () => {
    expect(intervalsFor(1000, 3_600_000_000, 10)).toBe("5s|5000ms|1m");
  });

  it("stays sized to the panel width without a step", () => {
    expect(intervalsFor(1000, WEEK_US)).toBe("10m|600000ms|10m15s");
  });

  it("sizes only $__rate_interval to a sent step, at any panel width", () => {
    expect(intervalsFor(1000, 300_000_000, 1)).toBe("200ms|200ms|1m");
    // 7d without a Step Value: the server steps 39m, so each rate window must span 39m plus one scrape.
    expect(intervalsFor(1000, WEEK_US, 2340)).toBe("10m|600000ms|39m15s");
    for (const width of [400, 2400]) {
      const [interval, intervalMs] = intervalsFor(width, WEEK_US).split("|");
      expect(intervalsFor(width, WEEK_US, 2340), `width=${width}`).toBe(
        `${interval}|${intervalMs}|39m15s`,
      );
    }
  });

  it("still agrees with the card's computePercentileWindow at short ranges", () => {
    const { replaceQueryValue } = makeComposable();
    for (const rangeSeconds of [900, 3600, 21600]) {
      const rangeUs = rangeSeconds * 1_000_000;
      const step = defaultPromqlStepSeconds(rangeUs);
      const panel = String(
        replaceQueryValue("x[$__percentile_interval]", 0, rangeUs, "promql", step).query,
      ).replace(/^x\[|\]$/g, "");
      expect(panel, `range=${rangeSeconds}s`).toBe(computePercentileWindow(rangeSeconds, 120, 15));
    }
  });
});

describe("variables used only in Step Value", () => {
  const promqlPanel = (panelStep: string | null, queryStep: string | null = null) =>
    ref({
      queryType: "promql",
      config: { step_value: panelStep },
      queries: [{ query: "rate(x[5m])", config: { step_value: queryStep } }],
    });
  const bucket = (value: string) => ({
    name: "bucket",
    type: "custom",
    value,
    isVariablePartialLoaded: true,
  });

  it.each([
    ["panel", promqlPanel("$bucket")],
    ["query", promqlPanel("0", "$bucket")],
  ])("makes the panel depend on a variable in the %s Step Value", (_level, panelSchema) => {
    const variablesData = makeVariablesData([bucket("5m")]);
    const inst = usePanelVariableSubstitution({
      panelSchema,
      variablesData,
      chartPanelRef: makeChartPanelRef(),
      store: makeStore(),
      log,
    });
    expect(inst.getDependentVariablesData()?.map((v: any) => v.name)).toEqual(["bucket"]);
    expect(inst.replaceQueryValue("$bucket", 0, 3_600_000_000, "promql").query).toBe("5m");

    variablesData.value.values = [bucket("1h")];
    expect(inst.variablesDataUpdated()).toBe(true);
    expect(inst.replaceQueryValue("$bucket", 0, 3_600_000_000, "promql").query).toBe("1h");
  });

  it("ignores a Step Value left on an SQL panel", () => {
    const inst = usePanelVariableSubstitution({
      panelSchema: ref({
        queryType: "sql",
        config: { step_value: "$bucket" },
        queries: [{ query: "SELECT 1", config: { step_value: "$bucket" } }],
      }),
      variablesData: makeVariablesData([bucket("5m")]),
      chartPanelRef: makeChartPanelRef(),
      store: makeStore(),
      log,
    });
    expect(inst.getDependentVariablesData()).toEqual([]);
  });
});
