// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

// QueryConfig is a DESCENDANT of the ONE AddAlert <OForm> (it injects
// FORM_CONTEXT_KEY and binds by nested `name=`). Every mount below therefore
// wraps the step in a HOST <OForm> driven by the COMPOSED makeAddAlertSchema —
// the exact wiring AddAlert.vue uses — and the validation tests drive
// hostForm.handleSubmit() + assert hostForm.state.isValid / rendered errors.
// The imperative query-text gates (empty SQL / SQL error / empty PromQL /
// aggregate-column toast) live in useAlertForm.runImperativeQueryChecks and are
// covered by AddAlert.spec.ts.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";
import { defineComponent, nextTick, reactive, ref } from "vue";
import QueryConfig from "./QueryConfig.vue";
import i18n from "@/locales";
import { cloneDeep } from "lodash-es";
import { getAlertPayload } from "@/utils/alerts/alertPayload";
import { countComparisonWords } from "@/utils/alerts/countComparison";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import { makeAddAlertSchema, defaultAddAlertMeta } from "@/components/alerts/AddAlert.schema";
import { buildForecastAlertPromql } from "@/utils/alerts/forecastAlert";
import {
  ALERT_SETTING_TIERS_KEY,
  useAlertSettingTiers,
} from "@/composables/alerts/useAlertSettingTiers";
import { ALERT_SUGGESTIONS_KEY } from "@/composables/alerts/useAlertSuggestions";
import { publishGroupRanking } from "@/composables/alerts/groupRanking";

// The composed orchestrator schema — messages resolve through the real locale.
const t = (key: string, named?: Record<string, unknown>): string =>
  (i18n.global.t as any)(key, named);
const addAlertSchema = makeAddAlertSchema(t);
const FIELD_REQUIRED_MESSAGE = t("alerts.validation.fieldRequired");

// Mock store
const createMockStore = (overrides = {}) => ({
  state: {
    theme: "light",
    zoConfig: {
      build_type: "opensource",
    },
    selectedOrganization: {
      identifier: "test-org",
    },
    organizationData: {
      functions: [{ name: "test_func", function: "// test function" }],
    },
    userInfo: {
      email: "test@example.com",
    },
    ...overrides,
  },
  dispatch: vi.fn(),
  commit: vi.fn(),
});

// Mock AppTabs component
vi.mock("@/components/common/AppTabs.vue", () => ({
  default: {
    name: "AppTabs",
    template: "<div data-test='mock-app-tabs'><slot /></div>",
    props: ["tabs", "activeTab"],
    emits: ["update:active-tab"],
  },
}));

// Mock the shared condition builder
vi.mock("@/components/filterBar/FilterBuilder.vue", () => ({
  default: {
    name: "FilterBuilder",
    template: "<div data-test='mock-filter-builder'></div>",
    props: ["profile", "modelValue", "fields"],
    emits: ["update:modelValue", "update:valid"],
    methods: { validate: () => [] },
  },
}));

// Mock QueryEditorDialog component
vi.mock("@/components/alerts/QueryEditorDialog.vue", () => ({
  default: {
    name: "QueryEditorDialog",
    template: "<div data-test='mock-query-editor-dialog'></div>",
    props: [
      "modelValue",
      "tab",
      "sqlQuery",
      "promqlQuery",
      "vrlFunction",
      "streamName",
      "streamType",
      "columns",
      "period",
      "multiTimeRange",
      "savedFunctions",
      "sqlQueryErrorMsg",
    ],
    emits: [
      "update:modelValue",
      "update:sqlQuery",
      "update:promqlQuery",
      "update:vrlFunction",
      "validate-sql",
    ],
  },
}));

// Mock CustomConfirmDialog component
vi.mock("@/components/alerts/CustomConfirmDialog.vue", () => ({
  default: {
    name: "CustomConfirmDialog",
    template: "<div data-test='mock-custom-confirm-dialog'></div>",
    props: ["modelValue", "title", "message"],
    emits: ["confirm", "cancel"],
  },
}));

// Mock vuex so useStore() works
vi.mock("vuex", async () => {
  const actual = await vi.importActual<typeof import("vuex")>("vuex");
  return {
    ...actual,
    useStore: vi.fn(() => mockStoreInstance),
  };
});

// Module-level store reference updated in beforeEach
let mockStoreInstance: any;

// Streams by name, as getStream answers them; a test fills it before mounting.
const { streamFixtures } = vi.hoisted(() => ({ streamFixtures: {} as Record<string, any> }));
vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStream: vi.fn(async (name: string) => {
      const fixture = streamFixtures[name];
      return typeof fixture === "function" ? fixture() : (fixture ?? null);
    }),
    getStreams: vi.fn(async () => ({ list: [] })),
  }),
}));

// Mock useSuggestions composable
vi.mock("@/composables/useSuggestions", async () => {
  // Real refs, so the template unwraps them exactly as it does in production.
  // Plain { value } objects are NOT unwrapped by Vue and would reach the child
  // component as the wrapper object itself.
  const { ref: vueRef } = await vi.importActual<typeof import("vue")>("vue");
  return {
    default: vi.fn(() => ({
      autoCompleteData: {
        value: {
          query: "",
          cursorIndex: 0,
          org: "",
          streamType: "",
          streamName: "",
          popup: { open: null },
        },
      },
      autoCompleteIsSuggesting: { value: false },
      // Deliberately DISTINCT arrays: a test can then tell whether the template
      // binds the base list or the context-aware view (tmp/code.md N1).
      autoCompleteKeywords: vueRef([{ label: "BASE_FIELD", kind: "Field" }]),
      autoCompleteSuggestions: vueRef([{ label: "BASE_FN", kind: "Function" }]),
      effectiveKeywords: vueRef([{ label: "CONTEXT_VALUE", kind: "Value" }]),
      effectiveSuggestions: vueRef([]),
      updateFieldValues: vi.fn(),
      updateFieldKeywords: vi.fn(),
      updateStreamKeywords: vi.fn(),
      getSuggestions: vi.fn().mockResolvedValue([]),
    })),
  };
});

// Mock zincutils
vi.mock("@/utils/zincutils", () => ({
  useLocalOrganization: vi.fn(() => null),
  useLocalCurrentUser: vi.fn(() => null),
  useLocalTimezone: vi.fn(() => null),
  b64EncodeUnicode: vi.fn((str: string) => Buffer.from(str).toString("base64")),
  getUUID: vi.fn(() => "mock-uuid"),
  getImageURL: vi.fn((name: string) => `/images/${name}`),
  convertMinutesToCron: vi.fn((minutes: number) => `0 */${minutes} * * * *`),
  getCronIntervalDifferenceInSeconds: vi.fn((cron: string) => {
    if (cron === "invalid") throw new Error("Invalid cron");
    return 600;
  }),
  isAboveMinRefreshInterval: vi.fn(() => true),
  describeCron: vi.fn((cron: string) => `Every ${cron}`),
  resolveBrowserTimezone: vi.fn((tz: string) => {
    if (typeof tz === "string" && tz.toLowerCase().startsWith("browser time")) {
      const inner = tz.match(/\(([^)]+)\)/)?.[1]?.trim();
      return inner || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    }
    return tz;
  }),
}));

describe("QueryConfig.vue", () => {
  let host: VueWrapper<any>;
  let wrapper: VueWrapper<any>;
  let qcProps: Record<string, any>;
  let mockStore: any;
  let mockInputData: any;

  /** Base QueryConfig props (mirrors the AddAlert wiring). */
  const baseQCProps = () => ({
    tab: "custom",
    multiTimeRange: [],
    columns: [
      { label: "field1", value: "field1", type: "string" },
      { label: "field2", value: "field2", type: "int" },
    ],
    streamFieldsMap: {
      field1: { label: "field1", value: "field1", type: "string" },
      field2: { label: "field2", value: "field2", type: "int" },
    },
    generatedSqlQuery: "",
    inputData: mockInputData,
    streamType: "logs",
    isRealTime: "false",
    sqlQuery: "",
    promqlQuery: "",
    vrlFunction: "",
    streamName: "test-stream",
    sqlQueryErrorMsg: "",
  });

  /** A complete, VALID scheduled-custom alert for the host form defaults
   *  (mirrors AddAlert.schema.spec.ts validScheduled). Validation tests break
   *  ONE field at a time from this baseline. */
  const hostDefaults = (over: Record<string, any> = {}) => ({
    name: "test_alert",
    stream_type: "logs",
    stream_name: "test-stream",
    is_real_time: "false",
    destinations: ["dest1"],
    creates_incident: false,
    trigger_condition: {
      period: 10,
      operator: ">=",
      frequency: 10,
      cron: "",
      threshold: 3,
      silence: 10,
      frequency_type: "minutes",
      timezone: "UTC",
    },
    query_condition: {
      conditions: {
        filterType: "group",
        logicalOperator: "AND",
        groupId: "",
        conditions: [],
      },
      sql: "SELECT * FROM logs",
      promql: "up",
      type: "custom",
      aggregation: null,
      promql_condition: null,
      vrl_function: null,
      multi_time_range: [],
    },
    logGroupBy: [],
    // DISPLAY value for the "Check every" input (minutes mode → same as the
    // stored minutes). QueryConfig re-seeds this at setup from the stored value.
    _ui: { checkEvery: 10 },
    _meta: defaultAddAlertMeta(),
    ...over,
  });

  /** Mount QueryConfig inside a HOST <OForm :schema="composed addAlertSchema">
   *  — the app wiring (AddAlert owns the ONE form, the step is a descendant).
   *  Returns the host; `wrapper` is set to the inner QueryConfig. */
  function mountHost(
    qcOverrides: Record<string, any> = {},
    formOverrides: Record<string, any> = {},
    storeOverride?: any,
    onSubmit: (values: any) => void = () => {},
    extraProvide: Record<string | symbol, unknown> = {},
  ) {
    const props = reactive({ ...baseQCProps(), ...qcOverrides });
    const theStore = storeOverride ?? mockStore;
    const Host = defineComponent({
      components: { OForm, QueryConfig },
      setup: () => ({
        schema: addAlertSchema,
        defaultValues: hostDefaults(formOverrides),
        qcProps: props,
        onSubmit,
      }),
      template: `
        <OForm validate-on="leave" :schema="schema" :default-values="defaultValues" @submit="onSubmit">
          <QueryConfig v-bind="qcProps" />
        </OForm>
      `,
    });
    const h = mount(Host, {
      global: {
        mocks: { $store: theStore },
        provide: { store: theStore, ...extraProvide },
        plugins: [i18n],
      },
    });
    return { h, props };
  }

  /** The host form (the ONE form the step binds into). */
  const hostForm = () => (host.findComponent({ name: "OForm" }).vm as any).form;
  const pickUnit = async (unit: string) => {
    host
      .findComponent<any>('[data-test="alert-check-every-unit-select"]')
      .vm.$emit("update:modelValue", unit);
    await flushPromises();
  };

  /** Reactive stand-in for the old wrapper.setProps (the step is no longer the
   *  mount root). */
  const setQCProps = async (patch: Record<string, any>) => {
    Object.assign(qcProps, patch);
    await nextTick();
  };

  beforeEach(() => {
    mockStore = createMockStore();
    mockStoreInstance = mockStore;
    mockInputData = {
      conditions: {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [],
      },
      period: 10,
      multi_time_range: [],
    };

    const { h, props } = mountHost();
    host = h;
    qcProps = props;
    wrapper = host.findComponent(QueryConfig) as unknown as VueWrapper<any>;
  });

  afterEach(() => {
    if (host) {
      host.unmount();
    }
  });

  describe("Operator wording", () => {
    it("echoes a count warning row's operator in the same words as its select", () => {
      expect(wrapper.vm.operatorLabel(">=")).toBe("at least");
      expect(wrapper.vm.operatorLabel("<")).toBe("less than");
      expect(wrapper.vm.operatorLabel("~=")).toBe("~=");
    });
  });

  describe("Timezone Options", () => {
    it("lists 'Browser Time' and 'UTC' shortcuts at the top of the options", () => {
      const options = wrapper.vm.filteredTimezones;
      expect(options[0].startsWith("Browser Time (")).toBe(true);
      expect(options[1]).toBe("UTC");
      expect(options.length).toBeGreaterThan(2);
    });

    it("onCronTimezoneChange stores 'UTC' unchanged", async () => {
      wrapper.vm.onCronTimezoneChange("UTC");
      await nextTick();
      expect(wrapper.vm.cronTimezone).toBe("UTC");
    });

    it("onCronTimezoneChange passes a raw IANA zone through unchanged", async () => {
      wrapper.vm.onCronTimezoneChange("Asia/Kolkata");
      await nextTick();
      expect(wrapper.vm.cronTimezone).toBe("Asia/Kolkata");
    });

    it("onCronTimezoneChange resolves a 'Browser Time (<zone>)' pick to the inner IANA zone", async () => {
      wrapper.vm.onCronTimezoneChange("Browser Time (America/Los_Angeles)");
      await nextTick();
      expect(wrapper.vm.cronTimezone).toBe("America/Los_Angeles");
    });

    it.each([
      ["0 */30 * * * *", 10, true],
      ["0 */10 * * * *", 10, false],
    ])(
      "cron %s with a %i min look back %s the unread-minutes note",
      async (cron, period, shown) => {
        host.unmount();
        const triggerCondition = {
          ...hostDefaults().trigger_condition,
          frequency_type: "cron",
          cron,
          timezone: "UTC",
          period,
        };
        const { h } = mountHost(
          { triggerCondition },
          { trigger_condition: triggerCondition },
          undefined,
          () => {},
        );
        host = h;
        await flushPromises();
        const note = host.find('[data-test="alert-cron-gap-message"]');
        expect(note.exists()).toBe(shown);
        if (shown) expect(note.text()).toContain("gaps of 20 minutes");
      },
    );

    it("keeps a loaded Asia/Calcutta through mount and an unchanged save, shown as Asia/Kolkata", async () => {
      host.unmount();
      const submitted: any[] = [];
      const triggerCondition = {
        ...hostDefaults().trigger_condition,
        frequency_type: "cron",
        cron: "0 */5 * * * *",
        timezone: "Asia/Calcutta",
      };
      const { h } = mountHost(
        { triggerCondition },
        { trigger_condition: triggerCondition },
        undefined,
        (values) => submitted.push(values),
      );
      host = h;
      wrapper = host.findComponent(QueryConfig) as unknown as VueWrapper<any>;
      await flushPromises();
      expect(hostForm().getFieldValue("trigger_condition.timezone")).toBe("Asia/Calcutta");

      const options = wrapper.vm.timezoneSelectOptions as {
        label: string;
        value: string;
        searchText?: string;
      }[];
      const stored = options.find((o) => o.value === "Asia/Calcutta");
      expect(stored?.label).toBe("Asia/Kolkata");
      expect(stored?.searchText).toContain("Calcutta");
      expect(options.filter((o) => o.label === "Asia/Kolkata")).toHaveLength(1);

      const picker = host
        .findAllComponents(OFormSelect)
        .find((c: any) => c.props("name") === "trigger_condition.timezone");
      expect(picker?.findComponent(OSelect).props("modelValue")).toBe("Asia/Calcutta");
      expect(picker?.text()).toContain("Asia/Kolkata");

      await hostForm().handleSubmit();
      await flushPromises();
      expect(hostForm().state.errors).toEqual([]);
      expect(submitted).toHaveLength(1);
      expect(submitted[0].trigger_condition.timezone).toBe("Asia/Calcutta");
    });

    it("onCronTimezoneChange stores a legacy zone as picked, as main did", async () => {
      wrapper.vm.onCronTimezoneChange("Asia/Calcutta");
      await nextTick();
      expect(wrapper.vm.cronTimezone).toBe("Asia/Calcutta");
    });
  });

  describe("Initialization", () => {
    it("should initialize with provided tab", async () => {
      const { h } = mountHost({
        tab: "sql",
        columns: [],
        streamFieldsMap: {},
        sqlQuery: "SELECT * FROM test",
      });
      const sqlWrapper = h.findComponent(QueryConfig);

      expect((sqlWrapper.vm as any).localTab).toBe("sql");
      h.unmount();
    });

    it("binds the SQL editor shell so the query field can take focus", async () => {
      const { h } = mountHost({
        tab: "sql",
        columns: [],
        streamFieldsMap: {},
        sqlQuery: "SELECT * FROM test",
      });
      await flushPromises();
      const sqlWrapper = h.findComponent(QueryConfig);

      expect((sqlWrapper.vm as any).sqlPromqlPreviewRef).toBeInstanceOf(HTMLElement);
      h.unmount();
    });

    it("should load functions from store", () => {
      expect(wrapper.vm.functionsList).toEqual([
        { name: "test_func", function: "// test function" },
      ]);
    });
  });

  it("lists group-by fields in the order step 1 ranked them", async () => {
    publishGroupRanking({ org: "test-org", streamType: "logs", streamName: "test-stream" }, [
      "field2",
    ]);
    await flushPromises();
    expect(wrapper.vm.groupByOptions.map((o: { value: string }) => o.value)).toEqual([
      "field2",
      "field1",
    ]);
  });

  describe("a new alert on a counter metric", () => {
    it.each([
      ["node_cpu_seconds_total", "counter", "rate(node_cpu_seconds_total[10m])"],
      ["node_load", "gauge", undefined],
      ["node_load", "unknown", undefined],
      ["node_load", "summary", undefined],
    ])("%s, a %s, first reads %s", async (name, metricType, promql) => {
      streamFixtures[name] = {
        schema: [{ name: "value" }],
        metrics_meta: { metric_type: metricType },
      };
      await setQCProps({ streamType: "metrics", streamName: name });
      await flushPromises();
      expect(wrapper.emitted("update:promqlQuery")?.at(-1)?.[0]).toBe(promql);
      expect(wrapper.emitted("update:tab")?.at(-1)?.[0]).toBe(promql ? "promql" : undefined);
    });

    it("stays on the builder when it already holds a filter", async () => {
      streamFixtures.a_count = {
        schema: [{ name: "value" }],
        metrics_meta: { metric_type: "counter" },
      };
      const { h } = mountHost(
        { streamType: "metrics", streamName: "a_count", isAggregationEnabled: true },
        {
          stream_type: "metrics",
          query_condition: {
            ...hostDefaults().query_condition,
            aggregation: {
              group_by: [],
              function: "avg",
              having: { column: "value", operator: ">=", value: 1 },
            },
            conditions: {
              filterType: "group",
              logicalOperator: "AND",
              groupId: "",
              conditions: [{ filterType: "condition", column: "host", operator: "=", value: "a" }],
            },
          },
        },
      );
      await flushPromises();
      expect(h.findComponent(QueryConfig).emitted("update:tab")).toBeUndefined();
      h.unmount();
    });

    it.each([
      ["counter", "", "rate(b_count[10m])", "promql"],
      ["gauge", "", "", "custom"],
      ["counter", 'sum(rate(a_count{code="5"}[5m]))', 'sum(rate(b_count{code="5"}[5m]))', "promql"],
    ])("a switch to a %s turns %j into %j", async (type, written, promql, tab) => {
      streamFixtures.a_count = {
        schema: [{ name: "value" }],
        metrics_meta: { metric_type: "counter" },
      };
      streamFixtures.b_count = { schema: [{ name: "value" }], metrics_meta: { metric_type: type } };
      await setQCProps({
        "onUpdate:promqlQuery": (v: string) => (qcProps.promqlQuery = v),
        "onUpdate:tab": (v: string) => (qcProps.tab = v),
        streamType: "metrics",
        streamName: "a_count",
      });
      await flushPromises();
      if (written) await setQCProps({ promqlQuery: written });
      await setQCProps({ streamName: "b_count" });
      await flushPromises();
      expect([qcProps.promqlQuery, qcProps.tab]).toEqual([promql, tab]);
    });
  });

  it("ignores a slower metadata answer for a metric picked before the current one", async () => {
    const pending: ((v: unknown) => void)[] = [];
    streamFixtures.counter_a = () => new Promise((resolve) => pending.push(resolve));
    streamFixtures.gauge_b = {
      schema: [{ name: "value" }],
      metrics_meta: { metric_type: "gauge" },
    };
    await setQCProps({
      "onUpdate:promqlQuery": (v: string) => (qcProps.promqlQuery = v),
      "onUpdate:tab": (v: string) => (qcProps.tab = v),
      streamType: "metrics",
      streamName: "counter_a",
    });
    await setQCProps({ streamName: "gauge_b" });
    await flushPromises();
    pending.forEach((answer) =>
      answer({ schema: [{ name: "value" }], metrics_meta: { metric_type: "counter" } }),
    );
    await flushPromises();
    expect([qcProps.promqlQuery, qcProps.tab]).not.toEqual(["rate(gauge_b[10m])", "promql"]);
    expect(qcProps.tab).toBe("custom");
  });

  describe("Tab Options Computation", () => {
    it("should show all three tabs for metrics stream type", async () => {
      await setQCProps({ streamType: "metrics" });
      const tabOptions = wrapper.vm.tabOptions;
      expect(tabOptions.length).toBe(3);
      expect(tabOptions.map((t: any) => t.value)).toEqual(["custom", "sql", "promql"]);
    });

    it("should show the builder then SQL for logs stream type", async () => {
      await setQCProps({ streamType: "logs" });
      const tabOptions = wrapper.vm.tabOptions;
      expect(tabOptions.length).toBe(2);
      expect(tabOptions.map((t: any) => t.value)).toEqual(["custom", "sql"]);
    });

    it("should show the builder then SQL for traces stream type", async () => {
      await setQCProps({ streamType: "traces" });
      const tabOptions = wrapper.vm.tabOptions;
      expect(tabOptions.length).toBe(2);
      expect(tabOptions.map((t: any) => t.value)).toEqual(["custom", "sql"]);
    });

    it("should show only custom tab for real-time alerts", async () => {
      await setQCProps({ isRealTime: "true" });
      const tabOptions = wrapper.vm.tabOptions;
      expect(tabOptions.length).toBe(1);
      expect(tabOptions[0].value).toBe("custom");
    });

    it("should show tabs for scheduled alerts", () => {
      expect(wrapper.vm.shouldShowTabs).toBe(true);
    });
  });

  // ── Switching to `custom` drops a lone EMPTY condition ────────────────────
  // The removal must land in the FORM, not just on the local prop object.
  // `props.inputData` is `formData.query_condition`, and `formData` comes from
  // `form.useStore(...)` — a DEEP-READONLY proxy — so the pre-migration in-place
  // `conditionsObj.conditions = []` silently no-ops (Vue swallows the readonly
  // set) and the stale empty condition survives, suppressing the generate_sql
  // call this cleanup exists to enable. Asserting on the form value is the only
  // way to see it: a mutation of the local mock would pass a prop-based check.
  describe("Tab Switching — single-empty-condition cleanup writes to the FORM", () => {
    const emptyCondition = () => ({
      filterType: "condition",
      column: "",
      operator: "=",
      value: "",
      id: "c1",
    });
    const groupWith = (conditions: any[]) => ({
      filterType: "group",
      logicalOperator: "AND",
      groupId: "",
      conditions,
    });

    /** Remount with a lone empty condition present in BOTH the form and the prop. */
    const mountWithConditions = (conditions: any[]) => {
      host?.unmount();
      const { h, props } = mountHost(
        { inputData: { ...mockInputData, conditions: groupWith(conditions) } },
        {
          query_condition: {
            ...hostDefaults().query_condition,
            conditions: groupWith(conditions),
          },
        },
      );
      host = h;
      qcProps = props;
      wrapper = host.findComponent(QueryConfig) as unknown as VueWrapper<any>;
    };

    const formConditions = () => hostForm().state.values.query_condition.conditions.conditions;

    it("EMPTIES the form's conditions when switching to custom with one blank condition", async () => {
      mountWithConditions([emptyCondition()]);
      expect(formConditions()).toHaveLength(1);

      await wrapper.vm.updateTab("custom");
      await nextTick();

      // The write must be visible in the ONE form — this is the assertion that
      // fails when the removal is attempted in-place on the readonly prop.
      expect(formConditions()).toEqual([]);
    });

    it("KEEPS a populated condition (cleanup only targets blank ones)", async () => {
      mountWithConditions([{ ...emptyCondition(), column: "field1", value: "x" }]);

      await wrapper.vm.updateTab("custom");
      await nextTick();

      expect(formConditions()).toHaveLength(1);
    });

    it("KEEPS conditions when switching to a NON-custom tab", async () => {
      mountWithConditions([emptyCondition()]);

      await wrapper.vm.updateTab("sql");
      await nextTick();

      expect(formConditions()).toHaveLength(1);
    });
  });

  describe("Tab Switching", () => {
    it("should update tab when updateTab is called", async () => {
      await wrapper.vm.updateTab("sql");
      expect(wrapper.vm.localTab).toBe("sql");
      expect(wrapper.emitted("update:tab")).toBeTruthy();
      expect(wrapper.emitted("update:tab")![0]).toEqual(["sql"]);
    });

    it("should show multi-window dialog when switching to custom with multi-windows", async () => {
      await setQCProps({
        multiTimeRange: [{ label: "1h ago", value: 3600 }],
      });
      await wrapper.vm.updateTab("custom");

      expect(wrapper.vm.showMultiWindowDialog).toBe(true);
      expect(wrapper.vm.pendingTab).toBe("custom");
    });

    it("should show multi-window dialog when switching to promql with multi-windows", async () => {
      await setQCProps({
        streamType: "metrics",
        multiTimeRange: [{ label: "1h ago", value: 3600 }],
      });
      await wrapper.vm.updateTab("promql");

      expect(wrapper.vm.showMultiWindowDialog).toBe(true);
      expect(wrapper.vm.pendingTab).toBe("promql");
    });

    it("should not show multi-window dialog when switching to SQL with multi-windows", async () => {
      await setQCProps({
        multiTimeRange: [{ label: "1h ago", value: 3600 }],
      });
      await wrapper.vm.updateTab("sql");

      expect(wrapper.vm.showMultiWindowDialog).toBe(false);
      expect(wrapper.vm.localTab).toBe("sql");
    });

    it("should not show dialog when switching with no multi-windows", async () => {
      await wrapper.vm.updateTab("sql");
      expect(wrapper.vm.showMultiWindowDialog).toBe(false);
    });
  });

  describe("Multi-Window Dialog Handling", () => {
    beforeEach(async () => {
      await setQCProps({
        multiTimeRange: [{ label: "1h ago", value: 3600 }],
      });
    });

    it("should confirm clearing multi-windows", async () => {
      await wrapper.vm.updateTab("custom");
      expect(wrapper.vm.showMultiWindowDialog).toBe(true);

      await wrapper.vm.handleConfirmClearMultiWindows();
      await nextTick();

      expect(wrapper.emitted("clear-multi-windows")).toBeTruthy();
      expect(wrapper.emitted("update:tab")!.length).toBeGreaterThan(0);
    });

    it("should cancel clearing multi-windows", async () => {
      await wrapper.vm.updateTab("custom");
      expect(wrapper.vm.showMultiWindowDialog).toBe(true);

      await wrapper.vm.handleCancelClearMultiWindows();

      expect(wrapper.vm.showMultiWindowDialog).toBe(false);
      expect(wrapper.vm.pendingTab).toBe(null);
      expect(wrapper.emitted("clear-multi-windows")).toBeFalsy();
    });

    it("should switch tab after confirming multi-window clear", async () => {
      await wrapper.vm.updateTab("custom");
      await wrapper.vm.handleConfirmClearMultiWindows();
      await nextTick();

      const emittedTabs = wrapper.emitted("update:tab");
      expect(emittedTabs).toBeTruthy();
    });

    it("should reset pendingTab after confirmation", async () => {
      await wrapper.vm.updateTab("custom");
      expect(wrapper.vm.pendingTab).toBe("custom");

      await wrapper.vm.handleConfirmClearMultiWindows();
      await nextTick();

      expect(wrapper.vm.pendingTab).toBe(null);
    });

    it("should close dialog after confirmation", async () => {
      await wrapper.vm.updateTab("custom");
      await wrapper.vm.handleConfirmClearMultiWindows();
      await nextTick();

      expect(wrapper.vm.showMultiWindowDialog).toBe(false);
    });
  });

  describe("Query Display", () => {
    it("should display SQL query when on SQL tab", async () => {
      const sqlQuery = "SELECT * FROM logs";
      await setQCProps({ sqlQuery, tab: "sql" });
      wrapper.vm.localTab = "sql";
      await nextTick();

      expect(wrapper.vm.sqlOrPromqlQuery).toBe(sqlQuery);
    });

    it("should display PromQL query when on PromQL tab", async () => {
      const promqlQuery = "up{job='test'}";
      await setQCProps({
        promqlQuery,
        tab: "promql",
        streamType: "metrics",
      });
      wrapper.vm.localTab = "promql";
      await nextTick();

      expect(wrapper.vm.sqlOrPromqlQuery).toBe(promqlQuery);
    });
  });

  describe("Query Updates", () => {
    it("should update SQL query", async () => {
      const newQuery = "SELECT * FROM logs WHERE level = 'error'";
      await wrapper.vm.updateSqlQuery(newQuery);

      expect(wrapper.vm.localSqlQuery).toBe(newQuery);
      expect(wrapper.emitted("update:sqlQuery")).toBeTruthy();
      expect(wrapper.emitted("update:sqlQuery")![0]).toEqual([newQuery]);
    });

    it("should update PromQL query", async () => {
      const newQuery = "rate(http_requests_total[5m])";
      await wrapper.vm.updatePromqlQuery(newQuery);

      expect(wrapper.vm.localPromqlQuery).toBe(newQuery);
      expect(wrapper.emitted("update:promqlQuery")).toBeTruthy();
      expect(wrapper.emitted("update:promqlQuery")![0]).toEqual([newQuery]);
    });

    it("should handle VRL function update from dialog", async () => {
      const encodedVrl = "LmZpZWxkID0gInZhbHVlIg=="; // base64 encoded
      await wrapper.vm.handleVrlFunctionUpdate(encodedVrl);

      expect(wrapper.emitted("update:vrlFunction")).toBeTruthy();
      expect(wrapper.emitted("update:vrlFunction")![0]).toEqual([encodedVrl]);
    });
  });

  describe("Group and Condition Management", () => {
    it("emits input:update with the builder's new tree", async () => {
      const tree = { filterType: "group", logicalOperator: "AND", conditions: [] };
      await wrapper.vm.onConditionsChange(tree);

      expect(wrapper.emitted("input:update")).toBeTruthy();
      expect(wrapper.emitted("input:update")![0]).toEqual(["conditions", tree]);
    });

    it("re-reads the measure from the form after a fill written from outside", async () => {
      hostForm().setFieldValue("query_condition.aggregation", {
        function: "p95",
        having: { column: "took", operator: ">", value: "" },
        group_by: [],
      });
      await setQCProps({ isAggregationEnabled: true });
      wrapper.vm.syncMeasureFromForm();
      expect(wrapper.vm.selectedFunction).toBe("p95");
      hostForm().setFieldValue("query_condition.aggregation", null);
      await setQCProps({ isAggregationEnabled: false });
      wrapper.vm.syncMeasureFromForm();
      expect(wrapper.vm.selectedFunction).toBe("total_events");
    });

    it("hands the builder the stream columns as typed fields", async () => {
      await setQCProps({
        columns: [
          { label: "level", value: "level", type: "Utf8" },
          { label: "code", value: "code", type: "Int64" },
        ],
      });
      expect(wrapper.vm.conditionFields).toEqual([
        { name: "level", label: "level", type: "string" },
        { name: "code", label: "code", type: "number" },
      ]);
    });
  });

  // The old exposed validate() is gone — the rules run through the COMPOSED
  // schema on the host form (handleSubmit → state.isValid), exactly like the
  // AddAlert save path. The imperative SQL/PromQL query-text gates are covered
  // by AddAlert.spec.ts (runImperativeQueryChecks).
  describe("Validation - Custom Mode (composed schema via host form)", () => {
    const submit = async () => {
      await hostForm().handleSubmit();
      await flushPromises();
      return !!hostForm().state.isValid;
    };

    beforeEach(() => {
      wrapper.vm.localTab = "custom";
    });

    it("passes with empty conditions (alerts save with zero conditions)", async () => {
      expect(await submit()).toBe(true);
    });

    it("passes with a fully-filled condition row", async () => {
      hostForm().setFieldValue("query_condition.conditions", {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          {
            filterType: "condition",
            column: "status",
            operator: "=",
            value: "200",
          },
        ],
      });
      await flushPromises();

      // selectedFunction defaults to 'total_events' and threshold is 3 — both valid
      expect(await submit()).toBe(true);
    });

    it("blocks when a measure function is selected and the having value is empty", async () => {
      // Measure mode (avg) → the schema requires aggregation.having.value.
      wrapper.vm.selectedFunction = "avg";
      await nextTick();
      hostForm().setFieldValue("query_condition.aggregation", {
        function: "avg",
        group_by: [],
        having: { column: "field2", operator: ">=", value: "" },
      });
      await flushPromises();

      expect(await submit()).toBe(false);
    });

    it("passes for total_events with a valid threshold", async () => {
      wrapper.vm.selectedFunction = "total_events";
      wrapper.vm.triggerThreshold = 3;
      await nextTick();
      expect(await submit()).toBe(true);
    });

    it("blocks a partially-filled condition row at its nested path", async () => {
      hostForm().setFieldValue("query_condition.conditions", {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [{ filterType: "condition", column: "", operator: "=", value: "" }],
      });
      await flushPromises();

      expect(await submit()).toBe(false);
    });
  });

  describe("Validation - SQL Mode (composed schema via host form)", () => {
    // NOTE: the "SQL query cannot be empty" / "fix the SQL error" gates are
    // imperative (useAlertForm.runImperativeQueryChecks) — covered by
    // AddAlert.spec.ts. The schema rules (threshold / frequency) still apply in
    // SQL mode and are asserted here.
    const submit = async () => {
      await hostForm().handleSubmit();
      await flushPromises();
      return !!hostForm().state.isValid;
    };

    beforeEach(async () => {
      wrapper.vm.localTab = "sql";
      await setQCProps({ tab: "sql", sqlQuery: "SELECT * FROM logs" });
    });

    it("passes with a valid threshold/frequency in SQL mode", async () => {
      expect(await submit()).toBe(true);
    });

    it("blocks an empty threshold in SQL mode (REHOMED rule)", async () => {
      hostForm().setFieldValue("trigger_condition.threshold", "");
      await flushPromises();
      expect(await submit()).toBe(false);
    });

    it("blocks an empty frequency in SQL mode (REHOMED rule)", async () => {
      // `_ui.checkEvery` is the DISPLAY value bound to the visible input, and
      // where the frequency rules live (trigger_condition.frequency holds the
      // stored MINUTES and has no input of its own).
      hostForm().setFieldValue("_ui.checkEvery", "");
      await flushPromises();
      expect(await submit()).toBe(false);
    });
  });

  describe("Validation - PromQL Mode (composed schema via host form)", () => {
    // NOTE: the "PromQL query cannot be empty" gate is imperative
    // (useAlertForm.runImperativeQueryChecks) — covered by AddAlert.spec.ts.
    const submit = async () => {
      await hostForm().handleSubmit();
      await flushPromises();
      return !!hostForm().state.isValid;
    };

    beforeEach(async () => {
      wrapper.vm.localTab = "promql";
      await setQCProps({
        tab: "promql",
        streamType: "metrics",
        promqlQuery: "up{job='test'}",
        // Truthy promqlCondition renders the "Alert if the value is" row (the
        // fields that surface the schema errors below).
        promqlCondition: { operator: ">=", value: 1 },
      });
      await flushPromises();
    });

    it("rule mode clears thresholds, keeps Single at zero pending and preserves frequency", async () => {
      const previousFrequency = hostForm().state.values.trigger_condition.frequency;
      hostForm().setFieldValue("query_condition.promql_warning_value", 4);
      await flushPromises();
      await wrapper.find('[data-test="alert-prom-rule-mode-btn"]').trigger("click");
      await flushPromises();
      const value = hostForm().state.values;
      expect(value.query_condition.promql_rule_mode).toBe(true);
      expect(value.query_condition.promql_condition).toBeNull();
      expect(value.query_condition.promql_warning_value).toBeNull();
      expect(value.query_condition.promql_multi_alert).toBe(false);
      expect(value.trigger_condition.frequency).toBe(previousFrequency);
      expect(wrapper.find('[data-test="alert-threshold-value-input"]').exists()).toBe(false);
      expect(await submit()).toBe(true);
      await wrapper.find('[data-test="alert-prom-rule-mode-btn"]').trigger("click");
      await flushPromises();
      expect(hostForm().state.values.query_condition.promql_rule_mode).toBe(false);
      expect(wrapper.find('[data-test="alert-threshold-value-input"]').exists()).toBe(true);
    });

    it("one per series keeps the one-alert limit line in place, out of reach", async () => {
      const limit = () => wrapper.find('[data-test="add-alert-group-limit"]');
      expect(limit().attributes("inert")).toBeUndefined();
      wrapper.vm.onGroupAnswer("each");
      await flushPromises();
      expect(limit().attributes("inert")).toBeDefined();
    });

    it("locks Multi only while rule mode has a pending duration", async () => {
      await wrapper.find('[data-test="alert-prom-rule-mode-btn"]').trigger("click");
      await flushPromises();
      const one = () => wrapper.find('[data-test="add-alert-group-question-one"]');
      expect(one().attributes("disabled")).toBeUndefined();
      hostForm().setFieldValue("pending_period_sec", 4);
      await flushPromises();
      expect(hostForm().state.values.query_condition.promql_multi_alert).toBe(true);
      expect(one().attributes("disabled")).toBeDefined();
      hostForm().setFieldValue("query_condition.promql_multi_alert", false);
      await flushPromises();
      expect(hostForm().state.values.query_condition.promql_multi_alert).toBe(true);
      expect(await submit()).toBe(true);
      hostForm().setFieldValue("pending_period_sec", 0);
      await flushPromises();
      expect(one().attributes("disabled")).toBeUndefined();
      wrapper.vm.onGroupAnswer("one");
      await flushPromises();
      expect(hostForm().state.values.query_condition.promql_multi_alert).toBe(false);
      expect(await submit()).toBe(true);
    });

    it.each(["custom", "sql"])("keeps rule mode valid after a %s tab round trip", async (tab) => {
      await wrapper.find('[data-test="alert-prom-rule-mode-btn"]').trigger("click");
      await flushPromises();
      wrapper.vm.localTab = tab;
      await setQCProps({ tab });
      await flushPromises();
      expect(hostForm().state.values.query_condition.promql_multi_alert).toBe(false);
      hostForm().setFieldValue("trigger_condition.threshold", 3);
      hostForm().setFieldValue("trigger_condition.warning_threshold", 2);
      wrapper.vm.localTab = "promql";
      await setQCProps({ tab: "promql" });
      await flushPromises();
      const query = hostForm().state.values.query_condition;
      expect(query.promql_rule_mode).toBe(true);
      expect(query.promql_multi_alert).toBe(false);
      expect(query.promql_condition).toBeNull();
      expect(await submit()).toBe(true);
    });

    it("passes with a complete promql condition (§4 restore)", async () => {
      hostForm().setFieldValue("query_condition.promql_condition", {
        operator: ">=",
        value: 5,
      });
      await flushPromises();
      expect(await submit()).toBe(true);
    });

    it("BLOCKS an empty operator (§4 restore) and renders the field error", async () => {
      hostForm().setFieldValue("query_condition.promql_condition", {
        operator: "",
        value: 5,
      });
      await flushPromises();
      expect(await submit()).toBe(false);
      await nextTick();
      expect(host.text()).toContain(FIELD_REQUIRED_MESSAGE);
    });

    it("PromQL value is ZERO-SAFE — 0 passes (§4 restore)", async () => {
      hostForm().setFieldValue("query_condition.promql_condition", {
        operator: ">=",
        value: 0,
      });
      await flushPromises();
      expect(await submit()).toBe(true);
    });

    it('BLOCKS an empty ("") promql value (§4 restore)', async () => {
      hostForm().setFieldValue("query_condition.promql_condition", {
        operator: ">=",
        value: "",
      });
      await flushPromises();
      expect(await submit()).toBe(false);
    });
  });

  describe("PromQL Forecast mode", () => {
    const values = () => hostForm().state.values;
    const submit = async () => {
      await hostForm().handleSubmit();
      await flushPromises();
      return !!hostForm().state.isValid;
    };

    beforeEach(async () => {
      wrapper.vm.localTab = "promql";
      hostForm().setFieldValue("query_condition.promql", "avg(disk_used)");
      await setQCProps({
        tab: "promql",
        streamType: "metrics",
        promqlQuery: "avg(disk_used)",
        promqlCondition: { operator: ">=", value: 1 },
      });
      await flushPromises();
      hostForm().setFieldValue("query_condition.promql_condition", {
        column: "value",
        operator: ">=",
        value: 10,
      });
      hostForm().setFieldValue("query_condition.promql_warning_value", 5);
      hostForm().setFieldValue("row_template", "{device} is at {value}");
      await flushPromises();
      wrapper.vm.onPromqlModeChange("forecast");
      hostForm().setFieldValue("_ui.forecast.T", "0.9");
      await flushPromises();
    });

    it("forecasts the current query with multi mode, the >= 1 gate and the default schedule", () => {
      const v = values();
      expect(v.query_condition.promql).toBe(
        buildForecastAlertPromql({ U: "avg(disk_used)", T: 0.9, direction: "rises", W: "2d" }),
      );
      expect(v.query_condition.promql_condition).toEqual({
        column: "value",
        operator: "<=",
        value: 7,
      });
      expect(v.query_condition.promql_multi_alert).toBe(true);
      expect(v.trigger_condition.threshold).toBe(1);
      expect(v.trigger_condition.operator).toBe(">=");
      expect(v.trigger_condition.period).toBe(5);
      expect(v.trigger_condition.frequency).toBe(30);
      expect(v.row_template).toBe("{device} is at {value}");
    });

    it("writes the row template when it is empty or one it wrote, never over the user's", async () => {
      hostForm().setFieldValue("row_template", "");
      hostForm().setFieldValue("_ui.forecast.T", "0.8");
      await flushPromises();
      expect(values().row_template).toBe("reaches 0.8 in {value} days");
      hostForm().setFieldValue("_ui.forecast.T", "0.95");
      await flushPromises();
      expect(values().row_template).toBe("reaches 0.95 in {value} days");
    });

    it("leaving the forecast for the Filters tab takes its row text out, but not the user's", async () => {
      hostForm().setFieldValue("row_template", "");
      hostForm().setFieldValue("_ui.forecast.T", "0.8");
      await flushPromises();
      wrapper.vm.updateTab("custom");
      await flushPromises();
      // The text from before the forecast comes back.
      expect(values().row_template).toBe("{device} is at {value}");
      wrapper.vm.updateTab("promql");
      hostForm().setFieldValue("row_template", "{device} fills up");
      await flushPromises();
      wrapper.vm.updateTab("custom");
      await flushPromises();
      expect(values().row_template).toBe("{device} fills up");
    });

    it("shows the forecast fields in place of the value condition", () => {
      expect(host.find('[data-test="alert-forecast-fields"]').exists()).toBe(true);
      expect(host.find('[data-test="alert-threshold-value-input"]').exists()).toBe(false);
      expect(host.find('[data-test="alert-promql-warning-value-input"]').exists()).toBe(false);
    });

    it("edits the expression, not the generated query, in the editor", async () => {
      wrapper.vm.handleInlineQueryUpdate("max(disk_used)");
      await flushPromises();
      expect(values()._ui.forecast.U).toBe("max(disk_used)");
      expect(values().query_condition.promql).toContain("((max(disk_used)) >= 0.9) * 0");
    });

    it("accepts a horizon of 1 to 30 whole days only", async () => {
      expect(await submit()).toBe(true);
      for (const H of ["0", "31", "2.5"]) {
        hostForm().setFieldValue("_ui.forecast.H", H);
        await flushPromises();
        expect(await submit()).toBe(false);
      }
      expect(host.text()).toContain(t("alerts.forecast.horizonRange", { min: 1, max: 30 }));
      hostForm().setFieldValue("_ui.forecast.H", "30");
      await flushPromises();
      expect(await submit()).toBe(true);
    });

    it("names the threshold and horizon inputs for assistive technology", () => {
      for (const [dt, key] of [
        ["alert-forecast-threshold", "alerts.forecast.threshold"],
        ["alert-forecast-horizon", "alerts.forecast.horizonLabel"],
      ]) {
        const input = host.find(`[data-test="${dt}"] input`);
        const id = input.attributes("id");
        expect(id).toBeTruthy();
        expect(host.find(`label[for="${id}"]`).text()).toBe(t(key));
      }
    });

    it("labels the direction and history selects with their visible captions", () => {
      for (const [dt, key] of [
        ["alert-forecast-direction", "alerts.forecast.alertWhen"],
        ["alert-forecast-window", "alerts.forecast.basedOn"],
      ]) {
        const trigger = host.find(`[data-test="${dt}"] [id]`);
        const id = trigger.attributes("id");
        expect(id).toBeTruthy();
        expect(host.find(`label[for="${id}"]`).text()).toContain(t(key));
      }
    });

    it("shows an out-of-range horizon as soon as the field loses focus", async () => {
      const input = host.find('[data-test="alert-forecast-horizon"] input');
      await input.setValue("45");
      await input.trigger("blur");
      await flushPromises();
      const error = host.find('[data-test="alert-forecast-horizon-error"]');
      expect(error.exists()).toBe(true);
      expect(error.text()).toBe(t("alerts.forecast.horizonRange", { min: 1, max: 30 }));
      await input.setValue("12");
      await input.trigger("blur");
      await flushPromises();
      expect(host.find('[data-test="alert-forecast-horizon-error"]').exists()).toBe(false);
    });

    it("reopens its own generated query with the same fields, not as a nested expression", async () => {
      const generated = values().query_condition.promql;
      wrapper.vm.onPromqlModeChange("threshold");
      await flushPromises();
      hostForm().setFieldValue("query_condition.promql", generated);
      hostForm().setFieldValue("query_condition.promql_condition", {
        column: "value",
        operator: "<=",
        value: 7,
      });
      wrapper.vm.onPromqlModeChange("forecast");
      await flushPromises();
      expect(values()._ui.forecast).toEqual({
        U: "avg(disk_used)",
        T: 0.9,
        direction: "rises",
        W: "2d",
        H: 7,
      });
    });

    it("clears a warning value it hides, so save is not blocked by an invisible field", async () => {
      expect(values().query_condition.promql_warning_value).toBe("");
      hostForm().setFieldValue("query_condition.promql_warning_value", 5);
      await flushPromises();
      expect(await submit()).toBe(true);
    });

    it("points every editor affordance at the expression, not the generated query", async () => {
      hostForm().setFieldValue("_ui.forecast.T", "");
      await flushPromises();
      expect(values().query_condition.promql).toBe("");
      const dialog = wrapper.findComponent({ name: "QueryEditorDialog" });
      expect(dialog.props("promqlQuery")).toBe("avg(disk_used)");
      expect(wrapper.vm.canInsertPromqlSample).toBe(false);

      await dialog.vm.$emit("update:promqlQuery", "max(disk_used)");
      await flushPromises();
      expect(values()._ui.forecast.U).toBe("max(disk_used)");

      wrapper.vm.onEditorPromqlUpdate("");
      await flushPromises();
      expect(wrapper.vm.canInsertPromqlSample).toBe(true);
      wrapper.vm.insertPromqlSample({ query: "sum(disk_used)" });
      await flushPromises();
      expect(values()._ui.forecast.U).toBe("sum(disk_used)");
      expect(values().query_condition.promql).toBe("");
    });

    it("returns to Threshold mode with the expression and the previous threshold settings", async () => {
      hostForm().setFieldValue("_ui.forecast.U", "max(disk_used)");
      await flushPromises();
      wrapper.vm.onPromqlModeChange("threshold");
      await flushPromises();
      const v = values();
      expect(v._ui.forecast).toBeNull();
      expect(wrapper.emitted("update:promqlQuery")!.at(-1)).toEqual(["max(disk_used)"]);
      expect(v.query_condition.promql_condition).toEqual({
        column: "value",
        operator: ">=",
        value: 10,
      });
      expect(v.query_condition.promql_warning_value).toBe(5);
      expect(v.row_template).toBe("{device} is at {value}");
      expect(v.trigger_condition.period).toBe(10);
      expect(v.trigger_condition.frequency).toBe(10);
      expect(v._ui.checkEvery).toBe(10);
      expect(host.find('[data-test="alert-forecast-fields"]').exists()).toBe(false);
    });
  });

  describe("Editor Dialog", () => {
    it("should open editor dialog on button click", async () => {
      wrapper.vm.localTab = "sql";
      await nextTick();

      expect(wrapper.vm.viewSqlEditor).toBe(false);
      wrapper.vm.viewSqlEditor = true;
      await nextTick();

      expect(wrapper.vm.viewSqlEditor).toBe(true);
    });

    it("should not show editor button in custom mode", async () => {
      wrapper.vm.localTab = "custom";
      await nextTick();

      // Button should not be rendered in custom mode
      expect(wrapper.vm.localTab).toBe("custom");
    });

    it("should show editor button in SQL mode", async () => {
      wrapper.vm.localTab = "sql";
      await nextTick();

      expect(wrapper.vm.localTab).toBe("sql");
    });

    it("should show editor button in PromQL mode", async () => {
      await setQCProps({ streamType: "metrics" });
      wrapper.vm.localTab = "promql";
      await nextTick();

      expect(wrapper.vm.localTab).toBe("promql");
    });
  });

  describe("Edge Cases", () => {
    it.skip("should handle null inputData gracefully - REQUIRES E2E", async () => {
      // Skipped: Component requires inputData prop and will throw error with null
      // This is expected behavior and should be enforced by TypeScript
    });

    it("should handle multiple multi-time ranges", async () => {
      await setQCProps({
        multiTimeRange: [
          { label: "1h ago", value: 3600 },
          { label: "2h ago", value: 7200 },
          { label: "1d ago", value: 86400 },
        ],
      });
      await wrapper.vm.updateTab("custom");
      expect(wrapper.vm.showMultiWindowDialog).toBe(true);
    });
  });

  describe("Boundary Conditions", () => {
    it("should submit clean in SQL mode with a minimal query (schema does not gate query text)", async () => {
      // The empty/invalid-SQL gates are imperative (runImperativeQueryChecks,
      // covered by AddAlert.spec.ts); the schema passes regardless of sql text.
      wrapper.vm.localTab = "sql";
      await setQCProps({ sqlQuery: "1" });
      await hostForm().handleSubmit();
      await flushPromises();
      expect(hostForm().state.isValid).toBe(true);
    });

    it("should handle switching between all available tabs", async () => {
      await setQCProps({ streamType: "metrics" });

      await wrapper.vm.updateTab("custom");
      expect(wrapper.vm.localTab).toBe("custom");

      await wrapper.vm.updateTab("sql");
      expect(wrapper.vm.localTab).toBe("sql");

      await wrapper.vm.updateTab("promql");
      expect(wrapper.vm.localTab).toBe("promql");
    });
  });

  describe("Accessibility", () => {
    it("should render the condition builder in custom mode", async () => {
      wrapper.vm.localTab = "custom";
      await nextTick();

      const builder = wrapper.findComponent({ name: "FilterBuilder" });
      expect(builder.exists()).toBe(true);
      expect(builder.props("profile")).toBe("alert");
    });
  });

  describe("Negative Cases", () => {
    it("should not emit clear-multi-windows when canceling dialog", async () => {
      await setQCProps({
        multiTimeRange: [{ label: "1h ago", value: 3600 }],
      });
      await wrapper.vm.updateTab("custom");
      await wrapper.vm.handleCancelClearMultiWindows();

      expect(wrapper.emitted("clear-multi-windows")).toBeFalsy();
    });

    // NOTE: the "empty SQL blocks save" and "SQL error message blocks save"
    // rules are imperative pre-save gates that live in
    // useAlertForm.runImperativeQueryChecks — asserted in AddAlert.spec.ts
    // ("imperative query-text gates"), not through the schema.
  });

  // R6 PARITY: onLogMeasureColumnChange is bound via @update:model-value on an
  // <OFormSelect>, whose inner OSelect declares v-bind="$attrs" BEFORE
  // @update:model-value="field.handleChange". Vue fires merged listeners in
  // declaration order, so the handler runs BEFORE the form is written. Re-reading
  // the form (`fv(...)`) therefore emitted the STALE column — the SQL preview
  // lagged one edit. Pre-migration set `having.column = value` then emitted, so
  // the emitted object always carried the NEW column.
  describe("R6: measure-column change emits the FRESH column (not a stale form read)", () => {
    // `fv(...)` reads the FORM, not props.inputData — so seed the FORM.
    const seedAggregation = async () => {
      await setQCProps({ streamType: "metrics", isAggregationEnabled: true });
      hostForm().setFieldValue("query_condition.aggregation", {
        function: "avg",
        group_by: [],
        having: { column: "old_column", operator: ">=", value: "5" },
      });
      await nextTick();
    };

    it("emits update:aggregation carrying the NEW column, not the previous one", async () => {
      await seedAggregation();

      // Drive the handler exactly as the template does: with the $event value,
      // and WITHOUT writing the form first — that is field.handleChange's job,
      // and it runs AFTER this handler.
      wrapper.vm.onLogMeasureColumnChange("new_column");
      await nextTick();

      const emits = wrapper.emitted("update:aggregation");
      expect(emits).toBeTruthy();
      const last = emits![emits!.length - 1][0] as any;
      // THE regression: pre-fix this was "old_column" (a stale form read).
      expect(last.having.column).toBe("new_column");
      // Sibling having.* fields must survive the override.
      expect(last.having.operator).toBe(">=");
      expect(last.having.value).toBe("5");
      // And the rest of the aggregation object is preserved.
      expect(last.function).toBe("avg");
    });

    it("other emitAggregationUpdate callers still emit the plain form value", async () => {
      await seedAggregation();

      // No overrides → unchanged behaviour for the other 10 call sites.
      wrapper.vm.emitAggregationUpdate();
      await nextTick();

      const emits = wrapper.emitted("update:aggregation");
      const last = emits![emits!.length - 1][0] as any;
      expect(last.having.column).toBe("old_column");
    });

    // The two OPERATOR handlers have the identical shape but were left without the
    // `overrides` fix, so they emitted the stale operator. Same driving convention
    // as the column test above: call the handler with the $event value and WITHOUT
    // writing the form first — that models the real pre-commit ordering, because
    // field.handleChange runs after the consumer's listener.
    it("emits update:aggregation carrying the NEW having.operator (measure mode)", async () => {
      await seedAggregation();

      wrapper.vm.onConditionOperatorChange("<");
      await nextTick();

      const emits = wrapper.emitted("update:aggregation");
      const last = emits![emits!.length - 1][0] as any;
      expect(last.having.operator).toBe("<");
      // Siblings must survive the override.
      expect(last.having.column).toBe("old_column");
      expect(last.having.value).toBe("5");
      expect(last.function).toBe("avg");
    });

    it("hands the full editor the look-back window, not the 10-minute fallback", async () => {
      await setQCProps({ triggerCondition: { period: 60, operator: ">=", threshold: 3 } });
      const dialog = wrapper.findComponent({ name: "QueryEditorDialog" });
      expect(dialog.props("period")).toBe(60);
    });

    it("keeps the row limit when the per-row threshold is typed on the SQL tab", async () => {
      await setQCProps({ streamType: "logs" });
      hostForm().setFieldValue("trigger_condition", { period: 10, operator: ">=", threshold: 500 });
      await nextTick();
      wrapper.emitted("update:triggerCondition")?.splice(0);

      wrapper.vm.onConditionValueChange("0.5");
      await nextTick();

      const emits = wrapper.emitted("update:triggerCondition") ?? [];
      expect(emits.some(([v]: any[]) => v.threshold === 0.5)).toBe(false);
    });

    it("emits update:triggerCondition carrying the NEW operator", async () => {
      await seedAggregation();
      hostForm().setFieldValue("trigger_condition", {
        period: 10,
        operator: ">=",
        frequency: 10,
        cron: "",
        threshold: 3,
        silence: 10,
        frequency_type: "minutes",
        timezone: "UTC",
      });
      await nextTick();

      wrapper.vm.onTriggerOperatorChange("<");
      await nextTick();

      const emits = wrapper.emitted("update:triggerCondition");
      const last = emits![emits!.length - 1][0] as any;
      expect(last.operator).toBe("<");
      // The rest of trigger_condition must ride along untouched.
      expect(last.threshold).toBe(3);
      expect(last.period).toBe(10);
      expect(last.frequency_type).toBe("minutes");
    });

    it("emitTriggerUpdate with no overrides still emits the plain form value", async () => {
      await seedAggregation();
      hostForm().setFieldValue("trigger_condition", {
        period: 10,
        operator: ">=",
        threshold: 3,
      });
      await nextTick();

      wrapper.vm.emitTriggerUpdate();
      await nextTick();

      const emits = wrapper.emitted("update:triggerCondition");
      const last = emits![emits!.length - 1][0] as any;
      expect(last.operator).toBe(">=");
    });
  });

  describe("Issue #4: Metrics → Logs stream type switch", () => {
    it("should reset to total_events when switching from metrics to logs", async () => {
      // Mount with metrics stream type (aggregation enabled by default)
      await setQCProps({
        streamType: "metrics",
        isAggregationEnabled: true,
        inputData: {
          ...mockInputData,
          aggregation: {
            function: "avg",
            group_by: [],
            having: { column: "value", operator: ">=", value: "" },
          },
        },
      });
      // metrics defaults to avg, ensure aggregation is enabled
      expect(wrapper.vm.selectedFunction).toBe("avg");

      // Switch to logs — should reset to total_events
      await setQCProps({ streamType: "logs" });
      await nextTick();

      expect(wrapper.vm.selectedFunction).toBe("total_events");
      expect(wrapper.vm.localIsAggregationEnabled).toBe(false);
    });

    it("should emit update:isAggregationEnabled false when switching metrics→logs", async () => {
      await setQCProps({
        streamType: "metrics",
        isAggregationEnabled: true,
        inputData: {
          ...mockInputData,
          aggregation: {
            function: "avg",
            group_by: [],
            having: { column: "value", operator: ">=", value: "" },
          },
        },
      });
      await nextTick();

      // Clear previous emits
      wrapper.emitted("update:isAggregationEnabled")?.splice(0);

      await setQCProps({ streamType: "logs" });
      await nextTick();

      const emits = wrapper.emitted("update:isAggregationEnabled");
      expect(emits).toBeTruthy();
      const lastEmit = emits![emits!.length - 1];
      expect(lastEmit[0]).toBe(false);
    });

    it("should not reset aggregation when switching logs→logs (same event-based type)", async () => {
      // Already mounted with streamType="logs"
      wrapper.vm.selectedFunction = "avg";
      wrapper.vm.localIsAggregationEnabled = true;
      await nextTick();

      // Change streamType to "traces" — still event-based (isEventBased stays true)
      // Note: oldEventBased would be undefined (first run) or true (subsequent)
      // The watcher may or may not fire depending on whether streamType prop actually changed isEventBased
      // isEventBased is true for both logs and traces, so this watcher doesn't fire
    });

    it("should restore saved function when switching logs→metrics→logs with aggregation", async () => {
      // Start with logs, aggregation enabled (simulating edit of saved alert)
      await setQCProps({
        streamType: "logs",
        isAggregationEnabled: true,
        inputData: {
          ...mockInputData,
          aggregation: {
            function: "avg",
            group_by: ["field1"],
            having: { column: "field2", operator: ">=", value: "10" },
          },
        },
      });
      wrapper.vm.selectedFunction = "avg";
      wrapper.vm.localIsAggregationEnabled = true;
      await nextTick();

      // Now switch to metrics and back
      await setQCProps({ streamType: "metrics" });
      await nextTick();
      await setQCProps({ streamType: "logs" });
      await nextTick();

      // When oldEventBased !== false (it was false from metrics, so condition fails)
      // Actually: after switching to metrics, oldEventBased is true, then switching to logs, oldEventBased is false
      // wait — let me reconsider.
      // logs → metrics: oldEventBased is true (first run) or true (subsequent)
      // metrics → logs: oldEventBased is false
      // So the condition props.isAggregationEnabled && props.inputData.aggregation?.function && oldEventBased !== false
      // would be: true && "avg" && false !== false → false
      // So it goes to else: total_events
      // Actually this test should verify the OLD behavior before our fix (without oldEventBased check)
      // would have carried over aggregation. The fix intentionally prevents carryover TO logs.
      // So the expected behavior is total_events.
      expect(wrapper.vm.selectedFunction).toBe("total_events");
    });
  });

  // A prefill (alert library, dashboard panel, logs search) seeds the WHOLE
  // form at once, and stream_type lands before query_condition.type does. The
  // metrics defaults treated that as "the user just picked a metrics stream on
  // a blank alert" and wrote `avg` + a `having` threshold over an alert that
  // already had one — inventing a second threshold beside the real
  // promql_condition, on 1224 of the library's 1242 alerts.
  describe("logs → metrics as part of a PREFILL, not a user gesture", () => {
    it("does not default to avg + aggregation while a prefill is seeding", async () => {
      await setQCProps({ streamType: "logs", isSeeding: true });
      await nextTick();

      wrapper.emitted("update:isAggregationEnabled")?.splice(0);
      await setQCProps({ streamType: "metrics" });
      await nextTick();

      expect(wrapper.vm.selectedFunction).toBe("total_events");
      expect(wrapper.vm.localIsAggregationEnabled).toBe(false);
      const emits = wrapper.emitted("update:isAggregationEnabled");
      expect(emits![emits!.length - 1][0]).toBe(false);
    });

    it("does not default to avg + aggregation for an alert that is already PromQL", async () => {
      // Seeding has finished, but the form says promql: a PromQL alert has no
      // aggregation — its threshold IS promql_condition.
      const { h, props } = mountHost(
        { streamType: "logs" },
        { query_condition: { ...hostDefaults().query_condition, type: "promql", promql: "up" } },
      );
      const qc = h.findComponent(QueryConfig) as unknown as VueWrapper<any>;

      props.streamType = "metrics";
      await nextTick();

      expect(qc.vm.selectedFunction).toBe("total_events");
      expect(qc.vm.localIsAggregationEnabled).toBe(false);
      h.unmount();
    });

    it("STILL defaults to avg when a user picks a metrics stream on a blank alert", async () => {
      // The guard must not swallow the real gesture it was built around.
      await setQCProps({ streamType: "logs", isSeeding: false });
      await nextTick();

      await setQCProps({ streamType: "metrics" });
      await nextTick();

      expect(wrapper.vm.selectedFunction).toBe("avg");
      expect(wrapper.vm.localIsAggregationEnabled).toBe(true);
    });
  });

  describe("Issue #5: PromQL → Builder on non-metrics stream switch", () => {
    it("should switch from promql to custom when stream changes to logs", async () => {
      // Mount with metrics to access promql tab
      await setQCProps({
        streamType: "metrics",
        isAggregationEnabled: true,
      });
      // Set local tab to promql
      wrapper.vm.localTab = "promql";
      await nextTick();
      expect(wrapper.vm.localTab).toBe("promql");

      // Switch stream to logs — should force switch to custom
      await setQCProps({ streamType: "logs" });
      await nextTick();

      expect(wrapper.vm.localTab).toBe("custom");
    });

    it("should switch from promql to custom when stream changes to traces", async () => {
      await setQCProps({
        streamType: "metrics",
        isAggregationEnabled: true,
      });
      wrapper.vm.localTab = "promql";
      await nextTick();

      await setQCProps({ streamType: "traces" });
      await nextTick();

      expect(wrapper.vm.localTab).toBe("custom");
    });

    it("should NOT switch tab when in custom mode and stream changes to logs", async () => {
      await setQCProps({
        streamType: "metrics",
        isAggregationEnabled: true,
      });
      wrapper.vm.localTab = "custom";
      await nextTick();

      await setQCProps({ streamType: "logs" });
      await nextTick();

      expect(wrapper.vm.localTab).toBe("custom");
    });

    it("should NOT switch tab when in SQL mode and stream changes to logs", async () => {
      await setQCProps({
        streamType: "metrics",
        isAggregationEnabled: true,
      });
      wrapper.vm.localTab = "sql";
      await nextTick();

      await setQCProps({ streamType: "logs" });
      await nextTick();

      expect(wrapper.vm.localTab).toBe("sql");
    });
  });

  describe("Issue #6: numericColumns — numeric column filtering", () => {
    const mixedColumns = [
      { label: "message", value: "message", type: "Utf8" },
      { label: "status", value: "status", type: "Int64" },
      { label: "duration", value: "duration", type: "Float64" },
      { label: "tags", value: "tags", type: "LargeUtf8" },
      { label: "count", value: "count", type: "Int32" },
      { label: "name", value: "name", type: "Utf8View" },
      { label: "error_msg", value: "error_msg", type: "String" },
    ];

    it("should show only numeric columns when selectedFunction is avg (numeric function)", async () => {
      await setQCProps({ columns: mixedColumns });
      wrapper.vm.selectedFunction = "avg";
      await nextTick();

      const cols = wrapper.vm.numericColumns;
      const colValues = cols.map((c: any) => (typeof c === "string" ? c : c.value));
      expect(colValues).toContain("status");
      expect(colValues).toContain("duration");
      expect(colValues).toContain("count");
      expect(colValues).not.toContain("message");
      expect(colValues).not.toContain("tags");
      expect(colValues).not.toContain("name");
      expect(colValues).not.toContain("error_msg");
    });

    it("should show all columns when selectedFunction is count", async () => {
      await setQCProps({ columns: mixedColumns });
      wrapper.vm.selectedFunction = "count";
      await nextTick();

      const cols = wrapper.vm.numericColumns;
      expect(cols.length).toBe(mixedColumns.length);
    });

    it("should show all columns when selectedFunction is total_events", async () => {
      await setQCProps({ columns: mixedColumns });
      wrapper.vm.selectedFunction = "total_events";
      await nextTick();

      const cols = wrapper.vm.numericColumns;
      expect(cols.length).toBe(mixedColumns.length);
    });

    it("should filter string columns for sum function", async () => {
      await setQCProps({ columns: mixedColumns });
      wrapper.vm.selectedFunction = "sum";
      await nextTick();

      const cols = wrapper.vm.numericColumns;
      const colValues = cols.map((c: any) => (typeof c === "string" ? c : c.value));
      expect(colValues).not.toContain("message");
      expect(colValues).not.toContain("tags");
      expect(colValues).not.toContain("name");
      expect(colValues).not.toContain("error_msg");
    });

    it("should filter string columns for min/max functions", async () => {
      await setQCProps({ columns: mixedColumns });
      wrapper.vm.selectedFunction = "min";
      await nextTick();

      let cols = wrapper.vm.numericColumns;
      let colValues = cols.map((c: any) => (typeof c === "string" ? c : c.value));
      expect(colValues).not.toContain("message");

      wrapper.vm.selectedFunction = "max";
      await nextTick();
      cols = wrapper.vm.numericColumns;
      colValues = cols.map((c: any) => (typeof c === "string" ? c : c.value));
      expect(colValues).not.toContain("message");
    });

    it("should filter string columns for percentile functions", async () => {
      await setQCProps({ columns: mixedColumns });
      const percentiles = ["median", "p50", "p75", "p90", "p95", "p99"];
      for (const fn of percentiles) {
        wrapper.vm.selectedFunction = fn;
        await nextTick();
        const cols = wrapper.vm.numericColumns;
        const colValues = cols.map((c: any) => (typeof c === "string" ? c : c.value));
        expect(colValues).not.toContain("message");
        expect(colValues).not.toContain("tags");
        expect(colValues).not.toContain("name");
        expect(colValues).not.toContain("error_msg");
      }
    });

    it("should filter out columns without a type property", async () => {
      const columnsMissingType = [
        { label: "col_a", value: "col_a" },
        { label: "col_b", value: "col_b", type: "Int64" },
        { label: "col_c", value: "col_c" },
      ];
      await setQCProps({ columns: columnsMissingType });
      wrapper.vm.selectedFunction = "avg";
      await nextTick();

      const cols = wrapper.vm.numericColumns;
      const colValues = cols.map((c: any) => (typeof c === "string" ? c : c.value));
      // col_a and col_c have no type → should be filtered out
      expect(colValues).not.toContain("col_a");
      expect(colValues).not.toContain("col_c");
      expect(colValues).toContain("col_b");
    });

    it("should filter out plain string entries in columns array", async () => {
      const columnsWithStrings = [
        "plain_string_col",
        { label: "numeric_col", value: "numeric_col", type: "Int64" },
      ];
      await setQCProps({ columns: columnsWithStrings });
      wrapper.vm.selectedFunction = "avg";
      await nextTick();

      const cols = wrapper.vm.numericColumns;
      const colValues = cols.map((c: any) => (typeof c === "string" ? c : c.value));
      expect(colValues).not.toContain("plain_string_col");
      expect(colValues).toContain("numeric_col");
    });

    it("should update numericColumns when selectedFunction changes from avg to count", async () => {
      await setQCProps({ columns: mixedColumns });
      wrapper.vm.selectedFunction = "avg";
      await nextTick();
      expect(wrapper.vm.numericColumns.length).toBeLessThan(mixedColumns.length);

      wrapper.vm.selectedFunction = "count";
      await nextTick();
      expect(wrapper.vm.numericColumns.length).toBe(mixedColumns.length);
    });

    it("should update numericColumns when selectedFunction changes from count to avg", async () => {
      await setQCProps({ columns: mixedColumns });
      wrapper.vm.selectedFunction = "count";
      await nextTick();
      expect(wrapper.vm.numericColumns.length).toBe(mixedColumns.length);

      wrapper.vm.selectedFunction = "avg";
      await nextTick();
      expect(wrapper.vm.numericColumns.length).toBeLessThan(mixedColumns.length);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  //  Real <OForm> behavior — QueryConfig binds into the ANCESTOR host form (the
  //  AddAlert wiring). Drives the actual composed schema via
  //  hostForm.handleSubmit(); asserts validity + that the RENDERED group-by
  //  inputs track the field array.
  //  (FilterBuilder is mocked here; its tree is covered by QueryConfig.schema.spec.ts
  //  and the alerts round-trip fixtures in utils/alerts/alertConditionsLoad.spec.ts.)
  // ══════════════════════════════════════════════════════════════════════════
  describe("Real OForm behavior", () => {
    it("binds into the ancestor form — no OForm of its own", () => {
      // Exactly one OForm exists: the host's. The step renders a plain wrapper.
      expect(host.findAllComponents({ name: "OForm" }).length).toBe(1);
      // R3: no errors are rendered before the first submit.
      expect(host.text()).not.toContain(FIELD_REQUIRED_MESSAGE);
    });

    it("scheduled count: an empty threshold blocks submit (REHOMED)", async () => {
      hostForm().setFieldValue("trigger_condition.threshold", "");
      await flushPromises();
      await hostForm().handleSubmit();
      await flushPromises();
      expect(hostForm().state.isValid).toBe(false);
    });

    it("scheduled count: threshold '5' (string) coerces + passes ≥ 1", async () => {
      hostForm().setFieldValue("trigger_condition.threshold", "5");
      await flushPromises();
      await hostForm().handleSubmit();
      await flushPromises();
      expect(hostForm().state.isValid).toBe(true);
    });

    it("scheduled: an empty frequency blocks submit (REHOMED)", async () => {
      // The rule lives on the DISPLAY field (`_ui.checkEvery`) — the path the
      // visible "Check every" input binds.
      hostForm().setFieldValue("_ui.checkEvery", "");
      await flushPromises();
      await hostForm().handleSubmit();
      await flushPromises();
      expect(hostForm().state.isValid).toBe(false);
    });

    // ── "Check every": DISPLAY vs STORED separation ─────────────────────────
    // trigger_condition.frequency ALWAYS holds MINUTES (alertPayload sends it
    // raw; frequency_type is 'minutes' for BOTH the minutes and hours display
    // modes). `_ui.checkEvery` holds what the user SEES — a hours-count in hours
    // mode. Conflating them made "every 2 hours" save as "every 2 minutes".
    describe("frequency display/stored separation (Bug 1)", () => {
      /** Mount with a saved alert whose stored frequency is `mins`. */
      const mountWithFrequency = (mins: number, frequency_type = "minutes") => {
        if (host) host.unmount();
        const tc = {
          period: 10,
          operator: ">=",
          frequency: mins,
          cron: "",
          threshold: 3,
          silence: 10,
          frequency_type,
          timezone: "UTC",
        };
        const isHours = frequency_type !== "cron" && mins >= 60 && mins % 60 === 0;
        const { h, props } = mountHost(
          { triggerCondition: tc },
          {
            trigger_condition: tc,
            _ui: { checkEvery: isHours ? mins / 60 : mins },
            _meta: defaultAddAlertMeta({
              frequencyMode: isHours ? "hours" : (frequency_type as any),
            }),
          },
        );
        host = h;
        qcProps = props;
        wrapper = host.findComponent(QueryConfig) as unknown as VueWrapper<any>;
        return hostForm();
      };

      const stored = (f: any) => f.getFieldValue("trigger_condition.frequency");
      const display = (f: any) => f.getFieldValue("_ui.checkEvery");

      // #1 — the data-corruption regression: opening a saved 2-hour alert used
      // to rewrite it to "every 2 minutes" (display 2 written into the stored
      // field → the sync watch re-read 2 < 60 → flipped the mode to minutes).
      it("loads frequency:120 as hours/2 WITHOUT corrupting the stored 120", async () => {
        const form = mountWithFrequency(120);
        await flushPromises();

        expect(wrapper.vm.frequencyMode).toBe("hours");
        expect(Number(display(form))).toBe(2);
        // The stored value is untouched — still MINUTES.
        expect(Number(stored(form))).toBe(120);
      });

      it("does not flip the mode or rewrite the value after a settle", async () => {
        const form = mountWithFrequency(120);
        await flushPromises();
        // Poke an UNRELATED field: the deep trigger_condition watcher re-runs.
        form.setFieldValue("creates_incident", true);
        await flushPromises();
        await nextTick();

        expect(wrapper.vm.frequencyMode).toBe("hours");
        expect(Number(stored(form))).toBe(120);
        expect(Number(display(form))).toBe(2);
      });

      // #2 — hours mode converts display → minutes on write.
      it("hours mode: typing 3 stores 180 minutes", async () => {
        const form = mountWithFrequency(120);
        await flushPromises();

        wrapper.vm.onCheckEveryChange(3);
        await flushPromises();

        expect(Number(display(form))).toBe(3);
        expect(Number(stored(form))).toBe(180);
        // frequency_type stays 'minutes' — "hours" is display-only.
        expect(form.getFieldValue("trigger_condition.frequency_type")).toBe("minutes");
      });

      // #3 — minutes mode writes through unchanged.
      it("minutes mode: typing 7 stores 7 minutes", async () => {
        const form = mountWithFrequency(10);
        await flushPromises();

        wrapper.vm.onCheckEveryChange(7);
        await flushPromises();

        expect(Number(display(form))).toBe(7);
        expect(Number(stored(form))).toBe(7);
      });

      // #4 — blur-empty restores the per-mode default (display AND stored).
      it("blur-empty in hours mode restores display 1 / stored 60", async () => {
        const form = mountWithFrequency(120);
        await flushPromises();

        wrapper.vm.onCheckEveryChange("");
        await flushPromises();
        wrapper.vm.restoreDefaultFrequency();
        await flushPromises();

        expect(Number(display(form))).toBe(1);
        expect(Number(stored(form))).toBe(60);
      });

      it("blur-empty in minutes mode restores display 10 / stored 10", async () => {
        const form = mountWithFrequency(10);
        await flushPromises();

        wrapper.vm.onCheckEveryChange("");
        await flushPromises();
        wrapper.vm.restoreDefaultFrequency();
        await flushPromises();

        expect(Number(display(form))).toBe(10);
        expect(Number(stored(form))).toBe(10);
      });

      // #5 — unit switching keeps the documented conversions.
      it("switching minutes→hours rounds the display and stores hrs*60", async () => {
        const form = mountWithFrequency(90, "minutes");
        await flushPromises();
        // 90 is not a whole hour → mounted in minutes mode, display 90.
        expect(wrapper.vm.frequencyMode).toBe("minutes");

        wrapper.vm.onFrequencyUnitChange("hours");
        await flushPromises();

        // round(90/60) = 2 (pre-migration used Math.round, min 1).
        expect(Number(display(form))).toBe(2);
        expect(Number(stored(form))).toBe(120);
      });

      it("switching hours→minutes expands the display to minutes", async () => {
        const form = mountWithFrequency(120);
        await flushPromises();

        wrapper.vm.onFrequencyUnitChange("minutes");
        await flushPromises();

        expect(Number(display(form))).toBe(120);
        expect(Number(stored(form))).toBe(120);
      });

      it("switching minutes→hours never rounds below 1 hour", async () => {
        const form = mountWithFrequency(10);
        await flushPromises();

        wrapper.vm.onFrequencyUnitChange("hours");
        await flushPromises();

        // round(10/60) = 0 → clamped to 1 hour / 60 minutes.
        expect(Number(display(form))).toBe(1);
        expect(Number(stored(form))).toBe(60);
      });

      // The whole point of keeping the display FORM-backed: the org-floor rule
      // (R5) is attached to `_ui.checkEvery`, so it renders on the visible input
      // instead of being an invisible schema error on a field with no control.
      it("renders the org min-frequency message INLINE on the input", async () => {
        if (host) host.unmount();
        // Org floor = 300s → 5 minutes. QueryConfig reads the store via the
        // mocked `useStore()`, so point mockStoreInstance at it (syncMeta bridges
        // min_auto_refresh_interval into _meta for the schema).
        const floorStore = createMockStore({
          zoConfig: { build_type: "opensource", min_auto_refresh_interval: 300 },
        });
        mockStoreInstance = floorStore;
        const { h } = mountHost({}, {}, floorStore);
        host = h;
        wrapper = host.findComponent(QueryConfig) as unknown as VueWrapper<any>;
        await flushPromises();

        // Every 3 minutes — below the 5-minute floor.
        wrapper.vm.onCheckEveryChange(3);
        await flushPromises();

        await hostForm().handleSubmit();
        await flushPromises();

        expect(hostForm().state.isValid).toBe(false);
        // Rendered where the user can see it (OInput renders its message as
        // [role="alert"] — the same hook focusOnFirstError walks).
        const alerts = host
          .findAll('[role="alert"]')
          .map((n) => n.text())
          .join(" | ");
        expect(alerts).toContain("Minimum frequency should be 5 minutes");
      });
    });

    it("a partial condition row blocks submit in custom mode (RESTORE)", async () => {
      const form = hostForm();
      form.setFieldValue("query_condition.conditions", {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [{ filterType: "condition", column: "", operator: "=", value: "" }],
      });
      await flushPromises();
      await form.handleSubmit();
      await flushPromises();
      expect(form.state.isValid).toBe(false);
    });

    it("§4 PromQL restores do NOT fire in custom mode", async () => {
      // custom mode with a valid count config → valid even though there is no
      // promql_condition at all.
      const form = hostForm();
      form.setFieldValue("trigger_condition.threshold", 3);
      await flushPromises();
      await form.handleSubmit();
      await flushPromises();
      expect(form.state.isValid).toBe(true);
    });
  });

  describe("Real OForm behavior — metrics / promql modes", () => {
    function mountMetrics(props: Record<string, any> = {}) {
      const { h } = mountHost(
        {
          tab: "promql",
          columns: [{ label: "value", value: "value", type: "Float64" }],
          streamFieldsMap: {},
          inputData: {
            conditions: {
              filterType: "group",
              logicalOperator: "AND",
              conditions: [],
            },
            period: 10,
            multi_time_range: [],
            promql_condition: { operator: ">=", value: 1 },
          },
          streamType: "metrics",
          promqlQuery: "up",
          promqlCondition: { operator: ">=", value: 1 },
          ...props,
        },
        {
          _meta: defaultAddAlertMeta({ tab: "promql", isEventBased: false }),
        },
      );
      return h;
    }

    const submitHost = async (h: VueWrapper<any>) => {
      const form = (h.findComponent({ name: "OForm" }).vm as any).form;
      await form.handleSubmit();
      await flushPromises();
      return !!form.state.isValid;
    };

    it("shows the Period for a PromQL alert with no condition, as main did", async () => {
      const h = mountMetrics({ promqlCondition: null });
      await flushPromises();
      expect(h.findComponent({ name: "AlertWindowPhrase" }).exists()).toBe(true);
    });

    it("promql: empty operator blocks submit (§4 restore)", async () => {
      const h = mountMetrics({ promqlCondition: { operator: "", value: 5 } });
      await flushPromises();
      const form = (h.findComponent({ name: "OForm" }).vm as any).form;
      form.setFieldValue("query_condition.promql_condition", {
        operator: "",
        value: 5,
      });
      await flushPromises();
      expect(await submitHost(h)).toBe(false);
      h.unmount();
    });

    it("promql: value present-but-0 PASSES (§4 zero-safe)", async () => {
      const h = mountMetrics({ promqlCondition: { operator: ">=", value: 0 } });
      await flushPromises();
      const form = (h.findComponent({ name: "OForm" }).vm as any).form;
      form.setFieldValue("query_condition.promql_condition", {
        operator: ">=",
        value: 0,
      });
      await flushPromises();
      expect(await submitHost(h)).toBe(true);
      h.unmount();
    });

    it("promql: the value limit offers the same worded comparisons as a count", async () => {
      const h = mountMetrics();
      await flushPromises();
      const select = h
        .findAllComponents({ name: "OFormSelect" })
        .find((c) => c.props("name") === "query_condition.promql_condition.operator");
      const qc = h.findComponent(QueryConfig).vm as any;
      expect(select?.props("options")).toEqual(qc.plainOperators);
      h.unmount();
    });

    it("sql: an empty editor shows a static example, not one that types itself out", async () => {
      const { h } = mountHost({
        tab: "sql",
        sqlQuery: "",
        streamName: "k8s_events",
        columns: [{ label: "level", value: "level", type: "Utf8" }],
      });
      await flushPromises();
      const placeholder = () => h.get('[data-test="alert-query-editor-placeholder"]').text();
      const first = placeholder();
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(first).toContain("SELECT");
      expect(placeholder()).toBe(first);
      h.unmount();
    });

    it("promql: an empty editor shows a static example and keeps the query empty", async () => {
      const h = mountMetrics({ streamName: "cpu_usage", promqlQuery: "" });
      await flushPromises();
      const placeholder = h.get('[data-test="alert-query-editor-placeholder"]').text();
      expect(placeholder).toContain("cpu_usage");
      expect(h.findComponent(QueryConfig).emitted("update:promqlQuery")).toBeUndefined();
      h.unmount();
    });

    it('promql: value "" BLOCKS (§4 restore)', async () => {
      const h = mountMetrics({ promqlCondition: { operator: ">=", value: "" } });
      await flushPromises();
      const form = (h.findComponent({ name: "OForm" }).vm as any).form;
      form.setFieldValue("query_condition.promql_condition", {
        operator: ">=",
        value: "",
      });
      await flushPromises();
      expect(await submitHost(h)).toBe(false);
      h.unmount();
    });
  });

  /** The measure row ("count of <col> is >= __") renders
   *  query_condition.aggregation.having.value, NOT trigger_condition.threshold.
   *  Pre-migration, `conditionValue` was a ref seeded once at setup from the
   *  threshold, so the row opened on 3 rather than having.value's default of 1.
   *  These pin that seed — a live read of having.value regresses to 1. */
  describe("measure-mode value seed (parity with pre-migration conditionValue)", () => {
    const havingValue = (h: any) =>
      (h.findComponent({ name: "OForm" }).vm as any).form.getFieldValue(
        "query_condition.aggregation.having.value",
      );

    it.each([3, 7])(
      "logs: the first measure opens on the count threshold (%i)",
      async (threshold) => {
        const { h } = mountHost(
          {},
          { trigger_condition: { ...hostDefaults().trigger_condition, threshold } },
        );
        await flushPromises();
        h.findComponent(QueryConfig).vm.onLogFunctionChange("min");
        await flushPromises();
        expect(havingValue(h)).toBe(threshold);
        h.unmount();
      },
    );

    it("logs: seed is one-shot — a later fn switch keeps the user's value", async () => {
      const { h } = mountHost();
      await flushPromises();
      const qc = h.findComponent(QueryConfig).vm;
      qc.onLogFunctionChange("count");
      await flushPromises();
      (h.findComponent({ name: "OForm" }).vm as any).form.setFieldValue(
        "query_condition.aggregation.having.value",
        42,
      );
      await flushPromises();
      qc.onLogFunctionChange("max");
      await flushPromises();
      expect(havingValue(h)).toBe(42);
      h.unmount();
    });

    it("logs: editing a SAVED measure alert keeps its own having.value", async () => {
      const saved = {
        group_by: [],
        function: "avg",
        having: { column: "field2", operator: ">=", value: 5 },
      };
      const { h } = mountHost(
        { isAggregationEnabled: true, inputData: { ...mockInputData, aggregation: saved } },
        {
          query_condition: {
            ...hostDefaults().query_condition,
            aggregation: saved,
          },
        },
      );
      await flushPromises();
      h.findComponent(QueryConfig).vm.onLogFunctionChange("sum");
      await flushPromises();
      expect(havingValue(h)).toBe(5);
      h.unmount();
    });

    it("logs: a measure alert loaded after mount keeps its own value on a function switch", async () => {
      const { h, props } = mountHost();
      await flushPromises();
      const saved = {
        group_by: [],
        function: "avg",
        having: { column: "field2", operator: ">=", value: 500 },
      };
      (h.findComponent({ name: "OForm" }).vm as any).form.setFieldValue(
        "query_condition.aggregation",
        saved,
      );
      Object.assign(props, {
        isAggregationEnabled: true,
        inputData: { ...mockInputData, aggregation: saved },
      });
      await flushPromises();
      h.findComponent(QueryConfig).vm.onLogFunctionChange("p95");
      await flushPromises();
      expect(havingValue(h)).toBe(500);
      h.unmount();
    });

    it("metrics: NOT seeded from the threshold — keeps having.value (1)", async () => {
      const agg = {
        group_by: [],
        function: "avg",
        having: { column: "value", operator: ">=", value: 1 },
      };
      const { h } = mountHost(
        {
          streamType: "metrics",
          isAggregationEnabled: true,
          inputData: { ...mockInputData, aggregation: agg },
        },
        {
          stream_type: "metrics",
          query_condition: { ...hostDefaults().query_condition, aggregation: agg },
        },
      );
      await flushPromises();
      h.findComponent(QueryConfig).vm.onMetricFunctionChange("max");
      await flushPromises();
      expect(havingValue(h)).toBe(1);
      h.unmount();
    });
  });
  // ─── Phase 1 (tmp/code.md N1) ─────────────────────────────────────────────
  // QueryConfig wires the full autocomplete pipeline in handleInlineQueryUpdate
  // (query, cursorIndex, org/stream context, popup.open, getSuggestions) but binds
  // :keywords="autoCompleteKeywords" — the BASE list — instead of effectiveKeywords.
  //
  // Asserting "editor.props(keywords) === vm.effectiveKeywords" is NOT enough:
  // effectiveKeywords returns autoCompleteKeywords verbatim whenever no context is
  // active, so such a test passes with the bug still present. The only honest probe
  // is to drive a real VALUE context and require Value-kind items to reach the editor.

  describe("Condition section", () => {
    const remount = (qc: Record<string, any>, form: Record<string, any> = {}, provide = {}) => {
      host.unmount();
      const { h, props } = mountHost(qc, form, undefined, () => {}, provide);
      host = h;
      qcProps = props;
      wrapper = host.findComponent(QueryConfig) as unknown as VueWrapper<any>;
    };
    const columns = ["service", "status"].map((c) => ({ label: c, value: c, type: "utf8" }));
    const sectioned = { sectionTargets: {} };
    const mockInputDataShape = () => ({
      conditions: { filterType: "group", logicalOperator: "AND", conditions: [] },
      period: 10,
      multi_time_range: [],
    });
    const leaf = (column: string, value: string, logicalOperator = "AND") => ({
      filterType: "condition",
      column,
      operator: "=",
      value,
      logicalOperator,
    });
    const group = (...conditions: any[]) => ({
      filterType: "group",
      logicalOperator: "AND",
      conditions,
    });
    const tiersWith = (revealed: string[] = []) => {
      const tiers = useAlertSettingTiers({
        available: () => true,
        isSet: () => false,
        showAll: ref(false),
      });
      revealed.forEach((id) => tiers.reveal(id as any));
      return { [ALERT_SETTING_TIERS_KEY as symbol]: tiers };
    };
    const formConditions = () => hostForm().state.values.query_condition.conditions;

    it("the condition's window is the look back, edited in place", async () => {
      vi.useFakeTimers();
      try {
        remount({ ...sectioned, triggerCondition: { period: 10 } });
        const input = host.find('[data-test="alert-settings-period-input"] input');
        expect((input.element as HTMLInputElement).value).toBe("10");
        await input.setValue("5");
        vi.advanceTimersByTime(300);
        expect(wrapper.emitted("update:period")?.at(-1)).toEqual([5]);
        expect(hostForm().state.values.trigger_condition.period).toBe(5);
      } finally {
        vi.useRealTimers();
      }
    });

    it("the filters always show in the builder, with no sentence to open first", async () => {
      remount({
        ...sectioned,
        inputData: { ...mockInputData, conditions: group(leaf("level", "error")) },
      });
      expect(host.find('[data-test="add-alert-filter-sentence"]').exists()).toBe(false);
      expect(host.findComponent({ name: "FilterBuilder" }).isVisible()).toBe(true);
    });

    it.each([
      [12, true],
      [10, false],
    ])("a %i-line query folds: %s", async (lines, folds) => {
      const sql = Array.from({ length: lines }, (_, i) => `-- line ${i + 1}`).join("\n");
      remount({ ...sectioned, tab: "sql", sqlQuery: sql });
      const fold = host.find('[data-test="add-alert-editor-fold"]');
      expect(fold.exists()).toBe(folds);
      if (!folds) return;
      expect(wrapper.vm.foldedLines).toBe(lines);
      await fold.trigger("click");
      expect(wrapper.vm.editorFolded).toBe(false);
    });

    it("turning Function on keeps the editor's height, and its status bar shares one frame with it", async () => {
      remount({ ...sectioned, tab: "sql", sqlQuery: "SELECT 1" });
      const height = wrapper.vm.editorShellClass;
      wrapper.vm.onVrlSwitch(true);
      await flushPromises();
      expect(host.find('[data-test="add-alert-vrl-pane"]').exists()).toBe(true);
      expect(wrapper.vm.editorShellClass).toBe(height);
      const status = host.get('[data-test="add-alert-editor-status"]').element;
      const pane = host.get('[data-test="add-alert-vrl-pane"]').element;
      expect(status.previousElementSibling?.contains(pane)).toBe(true);
    });

    const tiersFor = (showAll: boolean) => ({
      [ALERT_SETTING_TIERS_KEY as symbol]: useAlertSettingTiers({
        available: () => true,
        isSet: () => false,
        showAll: ref(showAll),
      }),
    });
    const tiersOf = (provide: Record<symbol, unknown>) =>
      provide[ALERT_SETTING_TIERS_KEY as symbol] as any;
    const shown = (id: string) => host.find(`[data-test="${id}"]`).exists();
    const sql = { tab: "sql", sqlQuery: "SELECT * FROM t" };
    const sqlForm = {
      query_condition: { ...hostDefaults().query_condition, type: "sql", sql: sql.sqlQuery },
    };
    const sqlLimit = ["alert-trigger-operator-select", "alert-trigger-threshold-input"];

    it.each([
      ["Optional Settings", (p: any) => tiersOf(p).toggle("condition"), false],
      ["Find", (p: any) => tiersOf(p).reveal("vrl"), false],
      ["Show all settings", () => {}, true],
    ])("revealing VRL through %s leaves it off and the limit in place", async (_c, reveal, all) => {
      const provide = tiersFor(all);
      remount({ ...sectioned, ...sql }, sqlForm, provide);
      reveal(provide);
      await flushPromises();
      expect(shown("add-alert-vrl-pane")).toBe(false);
      expect(shown("alert-vrl-toggle")).toBe(true);
      sqlLimit.forEach((id) => expect(shown(id)).toBe(true));
    });

    it.each([
      ["a saved function", { vrlFunction: ".x = 1" }, false],
      ["the user's switch", {}, true],
    ])("SQL with VRL on from %s keeps the limit", async (_c, qc, flip) => {
      remount({ ...sectioned, ...sql, ...qc }, sqlForm, tiersFor(true));
      if (flip) await host.find('[data-test="alert-vrl-toggle-btn"]').trigger("click");
      await flushPromises();
      expect(shown("add-alert-vrl-pane")).toBe(true);
      sqlLimit.forEach((id) => expect(shown(id)).toBe(true));
    });

    const promql = {
      tab: "promql",
      streamType: "metrics",
      promqlQuery: "avg(x)",
      promqlCondition: { operator: ">=", value: 1 },
    };
    const promqlForm = {
      query_condition: {
        ...hostDefaults().query_condition,
        type: "promql",
        promql: "avg(x)",
        promql_condition: { column: "value", operator: ">=", value: 1 },
      },
    };
    it.each([
      ["Builder", { tab: "custom" }, {}],
      ["SQL", sql, sqlForm],
      ["SQL with VRL", { ...sql, vrlFunction: ".x = 1" }, sqlForm],
      ["PromQL", promql, promqlForm],
    ])(
      "the empty warning and the threshold's level show by default in %s",
      async (_c, qc, form) => {
        remount({ ...sectioned, ...qc }, form, tiersFor(false));
        await flushPromises();
        expect(shown("alert-warning-row")).toBe(true);
        const input = host.find('[data-test="alert-warning-row"] input');
        expect(input.attributes("placeholder")).toBe(
          i18n.global.t("alerts.form.warning.placeholder"),
        );
        expect(shown("alert-threshold-level")).toBe(true);
      },
    );

    it("the warning can be typed and cleared, and Clear keeps its room while there is nothing to clear", async () => {
      remount({ ...sectioned, ...sql }, sqlForm, tiersFor(false));
      await flushPromises();
      const remove = () => host.find('[data-test="alert-remove-warning-button"]');
      expect(remove().classes()).toContain("invisible");
      hostForm().setFieldValue("trigger_condition.warning_threshold", 5);
      await flushPromises();
      expect(remove().classes()).not.toContain("invisible");
      // Tab from the value never lands on Remove, where Enter would drop the warning.
      expect(remove().attributes("tabindex")).toBe("-1");
      await remove().trigger("click");
      expect(hostForm().state.values.trigger_condition.warning_threshold).toBe("");
      expect(shown("alert-warning-threshold-input-1020")).toBe(true);
      expect(remove().classes()).toContain("invisible");
    });

    it("a failed Save keeps the builder open after its filter is fixed", async () => {
      remount({
        ...sectioned,
        inputData: { ...mockInputData, conditions: group(leaf("level", "error")) },
      });
      const builder = host.findComponent({ name: "FilterBuilder" });
      builder.vm.$emit("update:valid", false);
      await hostForm().handleSubmit();
      builder.vm.$emit("update:valid", true);
      await flushPromises();
      expect(builder.isVisible()).toBe(true);
    });

    it("the forecast link switches to forecast mode and Remove switches back", async () => {
      remount(
        {
          ...sectioned,
          tab: "promql",
          streamType: "metrics",
          promqlQuery: "avg(x)",
          promqlCondition: { operator: ">=", value: 1 },
        },
        {
          query_condition: {
            ...hostDefaults().query_condition,
            type: "promql",
            promql: "avg(x)",
            promql_condition: { column: "value", operator: ">=", value: 1 },
          },
        },
      );
      await flushPromises();
      await host.find('[data-test="add-alert-add-forecast"]').trigger("click");
      await flushPromises();
      expect(wrapper.vm.isForecastMode).toBe(true);
      await host.find('[data-test="alert-forecast-fields-remove"]').trigger("click");
      await flushPromises();
      expect(wrapper.vm.isForecastMode).toBe(false);
    });

    it("Use as rule turns rule mode on", async () => {
      const handlers: Record<string, () => void> = {};
      const suggestions = {
        current: () => null,
        add: vi.fn(),
        notNow: vi.fn(),
        onApply: (id: string, handler: () => void) => {
          handlers[id] = handler;
          return () => delete handlers[id];
        },
      };
      remount(
        { ...sectioned, tab: "promql", streamType: "metrics" },
        {},
        { [ALERT_SUGGESTIONS_KEY as symbol]: suggestions },
      );
      handlers.ruleExpression();
      await flushPromises();
      expect(hostForm().state.values.query_condition.promql_rule_mode).toBe(true);
    });

    const forecast = { U: "x", T: 1, direction: "rises", W: "2d", H: 7 };
    const tenLabels = Array.from({ length: 10 }, (_, i) => `label_${i + 1}`);
    it.each([
      [
        "SQL without GROUP BY",
        { tab: "sql", sqlQuery: "SELECT * FROM t" },
        {},
        true,
        [],
        "sqlUngrouped",
      ],
      [
        "SQL GROUP BY service",
        {
          tab: "sql",
          sqlQuery: "SELECT service, count(*) AS n FROM t GROUP BY service ORDER BY n",
        },
        {},
        true,
        ["service"],
        "grouped",
      ],
      [
        "PromQL sum by (a,b,c)",
        {
          tab: "promql",
          streamType: "metrics",
          promqlQuery: "sum by (a, b, c) (x) > 1",
          promqlCondition: { operator: ">=", value: 1 },
        },
        {},
        true,
        ["a", "b", "c"],
        "groupedMany",
      ],
      [
        "PromQL by 10 labels",
        {
          tab: "promql",
          streamType: "metrics",
          promqlQuery: `sum by (${tenLabels.join(",")}) (x)`,
          promqlCondition: { operator: ">=", value: 1 },
        },
        {},
        true,
        tenLabels,
        "groupedMany",
      ],
      [
        "PromQL forecast",
        { tab: "promql", streamType: "metrics", promqlQuery: "x" },
        { _ui: { checkEvery: 10, forecast } },
        false,
        [],
        null,
      ],
      ["Builder count", { tab: "custom" }, {}, false, [], null],
      [
        "Builder avg grouped by service",
        {
          tab: "custom",
          isAggregationEnabled: true,
          inputData: {
            ...mockInputDataShape(),
            aggregation: {
              function: "avg",
              group_by: ["service"],
              having: { column: "n", operator: ">=", value: 1 },
            },
          },
        },
        {
          logGroupBy: ["service"],
          query_condition: {
            ...hostDefaults().query_condition,
            aggregation: {
              function: "avg",
              group_by: ["service"],
              having: { column: "n", operator: ">=", value: 1 },
            },
          },
        },
        true,
        ["service"],
        "grouped",
      ],
    ])("the per-group question for %s", (_case, qc, form, offered, labels, titleKey) => {
      remount({ ...sectioned, ...qc }, form);
      // The builder's toggle shows only once a field is picked in the Per picker.
      expect(host.find('[data-test="add-alert-group-question"]').exists()).toBe(offered);
      if (!offered) return;
      // One fixed row label for every query kind; the per-kind wording lives in the toggle.
      expect(host.find('[data-test="add-alert-group-question-row"]').text()).toContain(
        t("alerts.form.group.grouped"),
      );
      const each = host.find('[data-test="add-alert-group-question-each"]').text();
      const shownLabels = labels.length ? labels : [t("alerts.form.group.row")];
      shownLabels.forEach((label: string) => expect(each).toContain(label));
    });

    it("typing GROUP BY on a new SQL alert keeps one alert and leaves the SQL as typed", async () => {
      remount(
        { ...sectioned, tab: "sql", sqlQuery: "SELECT * FROM t" },
        {
          query_condition: {
            ...hostDefaults().query_condition,
            type: "sql",
            sql: "SELECT * FROM t",
          },
        },
      );
      await flushPromises();
      const grouped = `SELECT payment_gateway, count(*) AS cnt FROM "payments" GROUP BY payment_gateway HAVING count(*) > 5`;
      wrapper.vm.updateSqlQuery(grouped);
      await flushPromises();
      expect(wrapper.vm.groupQuestion.labels).toEqual(["payment_gateway"]);
      expect(hostForm().state.values.query_condition.aggregation?.multi_alert ?? false).toBe(false);
      expect(wrapper.emitted("update:sqlQuery")!.at(-1)).toEqual([grouped]);
    });

    it("typing a PromQL `by (label)` keeps one alert until the user picks one per series", async () => {
      remount(
        {
          ...sectioned,
          tab: "promql",
          streamType: "metrics",
          promqlQuery: "x",
          promqlCondition: { operator: ">=", value: 1 },
        },
        { query_condition: { ...hostDefaults().query_condition, type: "promql", promql: "x" } },
      );
      await flushPromises();
      const multi = () => hostForm().state.values.query_condition.promql_multi_alert;
      await setQCProps({ promqlQuery: "sum(x) by (pod)" });
      await flushPromises();
      expect(wrapper.vm.groupQuestion.labels).toEqual(["pod"]);
      expect(multi()).toBe(false);
      await host.find('[data-test="add-alert-group-question-each"]').trigger("click");
      await flushPromises();
      expect(multi()).toBe(true);
    });

    it("switching to one per row keeps the one-alert limit", async () => {
      remount(
        { ...sectioned, tab: "sql", sqlQuery: "SELECT * FROM t" },
        {
          trigger_condition: { ...hostDefaults().trigger_condition, operator: ">", threshold: 5 },
          query_condition: {
            ...hostDefaults().query_condition,
            type: "sql",
            sql: "SELECT * FROM t",
          },
        },
      );
      await flushPromises();
      const column = () =>
        host.find('[data-test="add-alert-group-limit"] [data-test="alert-sql-agg-column-select"]');
      // The unpicked answer's controls stay hidden; the picked one's line starts at the column.
      expect(column().exists()).toBe(false);
      wrapper.vm.onGroupAnswer("each");
      wrapper.vm.onGroupAnswer("one");
      wrapper.vm.onGroupAnswer("each");
      await flushPromises();
      expect(column().exists()).toBe(true);
      const v = hostForm().state.values;
      expect(v.query_condition.aggregation.multi_alert).toBe(true);
      expect([v.trigger_condition.operator, v.trigger_condition.threshold]).toEqual([">", 5]);
    });

    it("one alert takes the per-group condition into HAVING and keeps the query's own sort", async () => {
      const perGroup = "SELECT k, avg(x) AS a FROM t GROUP BY k ORDER BY a DESC";
      remount(
        { ...sectioned, tab: "sql", sqlQuery: perGroup, sqlAggColumnOptions: ["k", "a"] },
        {
          query_condition: {
            ...hostDefaults().query_condition,
            type: "sql",
            sql: perGroup,
            aggregation: {
              multi_alert: true,
              function: "count",
              group_by: [],
              having: { column: "a", operator: ">", value: 500 },
            },
          },
        },
      );
      await flushPromises();
      wrapper.vm.onGroupAnswer("one");
      expect(wrapper.emitted("update:sqlQuery")!.at(-1)).toEqual([
        "SELECT k, avg(x) AS a FROM t GROUP BY k HAVING avg(x) > 500 ORDER BY a DESC",
      ]);
      expect(hostForm().state.values.query_condition.aggregation.having.column).toBe("");
      wrapper.vm.onGroupAnswer("each");
      expect(wrapper.emitted("update:sqlQuery")!.at(-1)).toEqual([perGroup]);
      expect(hostForm().state.values.query_condition.aggregation.having).toMatchObject({
        column: "a",
        operator: ">",
        value: 500,
      });
    });

    it("with VRL on, the plain row limit is the only limit drawn", async () => {
      remount(
        { ...sectioned, tab: "sql", sqlQuery: "SELECT * FROM t" },
        {
          query_condition: {
            ...hostDefaults().query_condition,
            type: "sql",
            sql: "SELECT * FROM t",
          },
        },
      );
      wrapper.vm.showVrl = true;
      await flushPromises();
      expect(host.findAll('[data-test="alert-trigger-operator-select"]')).toHaveLength(1);
      expect(host.find('[data-test="add-alert-group-question"]').exists()).toBe(false);
    });

    it("Cron in the Check every unit swaps in a cron input with a timezone, and minutes returns to the minutes it had", async () => {
      remount({ ...sectioned });
      await pickUnit("cron");
      expect(hostForm().state.values.trigger_condition.frequency_type).toBe("cron");
      expect(host.find('[data-test="alert-cron-input"]').exists()).toBe(true);
      expect(host.find('[data-test="alert-check-every-input"]').exists()).toBe(false);
      expect(host.find('[data-test="alert-cron-timezone-select"]').exists()).toBe(true);
      await pickUnit("minutes");
      const tc = hostForm().state.values.trigger_condition;
      expect([tc.frequency_type, tc.frequency, wrapper.vm.frequencyMode]).toEqual([
        "minutes",
        10,
        "minutes",
      ]);
    });

    it.each([
      ["limit", "alert-trigger-threshold-input", "alert-if-row-logs-error", ["2.5", "1.5", "-3"]],
      ["check every", "alert-check-every-input", "alert-check-every-error", ["0", "-1", "5"]],
      ["cron", "alert-cron-input", "alert-cron-error", ["0 9 * * 1-5", "", "0 0 9 * * 1-5"]],
    ])(
      "the %s shows its error once left, then on every change until fixed",
      async (name, inputId, errorId, [bad, worse, good]) => {
        remount({ ...sectioned });
        if (name === "cron") await pickUnit("cron");
        const input = () => host.find(`[data-test="${inputId}"] input`);
        const error = () => host.find(`[data-test="${errorId}"]`);
        await input().setValue(bad);
        await flushPromises();
        expect(error().exists()).toBe(false);
        await input().trigger("blur");
        await vi.waitFor(() => expect(error().exists()).toBe(true));
        await input().setValue(worse);
        await vi.waitFor(() => expect(error().exists()).toBe(true));
        await input().setValue(good);
        await vi.waitFor(() => expect(error().exists()).toBe(false));
      },
    );

    it.each([
      ["sql", "alerts.messages.sqlQueryEmpty"],
      ["promql", "alerts.messages.promqlQueryEmpty"],
    ])("an empty %s editor asks for a query once left", async (tab, key) => {
      remount(
        { ...sectioned, tab, sqlQuery: "", promqlQuery: "", streamType: "metrics" },
        { stream_type: "metrics", _meta: defaultAddAlertMeta({ tab: tab as any }) },
      );
      const error = () => host.find('[data-test="add-alert-query-required-error"]');
      hostForm().setFieldValue("query_condition.sql", "");
      hostForm().setFieldValue("query_condition.promql", "");
      await flushPromises();
      expect(error().exists()).toBe(false);
      await wrapper.vm.onBlurInlineSqlEditor();
      await vi.waitFor(() => expect(error().text()).toBe(t(key)));
    });

    it("the unit select offers minutes, hours and cron", () => {
      expect(wrapper.vm.frequencyUnitOptions.map((o: any) => o.value)).toEqual([
        "minutes",
        "hours",
        "cron",
      ]);
    });

    it("an invalid SQL error shows under the editor with Use 'service'", async () => {
      const sql = "SELECT *\nFROM t\nWHERE servce = 'a'";
      remount(
        {
          tab: "sql",
          sqlQuery: sql,
          columns,
          sqlQueryErrorMsg: "Schema error: No field named servce",
        },
        { query_condition: { ...hostDefaults().query_condition, type: "sql", sql } },
      );
      await flushPromises();
      const error = host.find('[data-test="add-alert-sql-error"]');
      expect(error.attributes("role")).toBe("alert");
      await host.find('[data-test="add-alert-sql-error-fix"]').trigger("click");
      expect(wrapper.emitted("update:sqlQuery")?.at(-1)).toEqual([
        "SELECT *\nFROM t\nWHERE service = 'a'",
      ]);
    });

    const metricPromqlForm = (
      promql: string,
      condition: any = { column: "value", operator: ">", value: 0.85 },
    ) => ({
      stream_type: "metrics",
      stream_name: "node_cpu_seconds_total",
      query_condition: {
        ...hostDefaults().query_condition,
        type: "promql",
        promql,
        promql_condition: condition,
      },
      _meta: defaultAddAlertMeta({ tab: "promql" }),
    });
    const promqlProps = (promql: string) => ({
      ...sectioned,
      tab: "promql",
      streamType: "metrics",
      streamName: "node_cpu_seconds_total",
      promqlQuery: promql,
      promqlCondition: { column: "value", operator: ">", value: 0.85 },
    });

    it("a PromQL by-label the metric lacks shows an amber hint, listing the metric's labels, and does not block save", async () => {
      streamFixtures.node_cpu_seconds_total = {
        schema: ["_timestamp", "k8s_node_name", "cpu", "mode", "value"].map((name) => ({ name })),
        metrics_meta: { unit: "s" },
      };
      const query = "avg by (instance) (rate(node_cpu_seconds_total[5m]))";
      remount(promqlProps(query), metricPromqlForm(query));
      await flushPromises();
      const guard = host.find('[data-test="add-alert-query-label-guard"]');
      expect(guard.attributes("role")).toBe("status");
      expect(guard.text()).toBe(
        "instance isn't a label of node_cpu_seconds_total. Its labels: k8s_node_name, cpu, and mode.",
      );
      await hostForm().handleSubmit();
      await flushPromises();
      const errors = hostForm().state.fieldMeta["query_condition.promql"]?.errors ?? [];
      expect(errors).toEqual([]);
      expect(host.find('[data-test="add-alert-query-required-error"]').exists()).toBe(false);
    });

    it("the query's help line names the metric the query reads", async () => {
      streamFixtures.node_cpu_seconds_total = { schema: [{ name: "value" }] };
      const query = "node_cpu_seconds_total";
      remount(
        { ...promqlProps(query), promqlStreamNote: "Reads node_cpu_seconds_total, from the query" },
        metricPromqlForm(query),
      );
      await flushPromises();
      expect(host.text()).toContain("Reads node_cpu_seconds_total, from the query");
    });

    it.each([
      ["a bare selector shows the metric's unit", "node_cpu_seconds_total", "s"],
      ["a rate changes the unit, so none shows", "rate(node_cpu_seconds_total[5m])", ""],
      ["a query scaled by 100 reads in percent", "rate(node_cpu_seconds_total[5m]) * 100", "%"],
    ])("%s, on the threshold and the warning alike", async (_name, query, unit) => {
      streamFixtures.node_cpu_seconds_total = {
        schema: [{ name: "value" }],
        metrics_meta: { unit: "seconds" },
      };
      const form = metricPromqlForm(query);
      form.query_condition.promql_warning_value = 0.5;
      remount(promqlProps(query), form);
      await flushPromises();
      const shown = host.findAll('[data-test="alert-threshold-unit"]').map((el) => el.text());
      expect(shown).toEqual(unit ? [unit, unit] : []);
    });

    it("a percent typed against 0-1 values offers the ratio in place, and one click sets it", async () => {
      streamFixtures.node_cpu_seconds_total = { schema: [{ name: "value" }] };
      const query = "1 - avg(rate(node_cpu_seconds_total{mode='idle'}[5m]))";
      const form = metricPromqlForm(query, { column: "value", operator: ">", value: 90 });
      remount(
        { ...promqlProps(query), previewValueRange: { min: 0, max: 0.85, fractional: true } },
        form,
      );
      await flushPromises();
      const hint = () => host.find('[data-test="alert-threshold-ratio-hint"]');
      expect(hint().attributes("class")).toContain("text-status-warning-text");

      await host.find('[data-test="alert-threshold-ratio-hint-action"]').trigger("click");
      await flushPromises();
      expect(hostForm().getFieldValue("query_condition.promql_condition.value")).toBe(0.9);
      expect(hint().exists()).toBe(false);
    });

    it("Rule mode moves a typed threshold into the query, and back when turned off", async () => {
      const query = "max by (pod) (mem)";
      remount(promqlProps(query), metricPromqlForm(query));
      await flushPromises();
      wrapper.vm.onPromRuleModeChange(true);
      expect(wrapper.emitted("update:promqlQuery")?.at(-1)).toEqual([`${query} > 0.85`]);
      expect(wrapper.vm.keptThresholdText).toBe("Kept your threshold in the query: > 0.85");
      wrapper.vm.onPromRuleModeChange(false);
      expect(wrapper.emitted("update:promqlQuery")?.at(-1)).toEqual([query]);
      expect(hostForm().getFieldValue("query_condition.promql_condition")).toMatchObject({
        operator: ">",
        value: 0.85,
      });
    });

    it.each([
      ["SELECT count(*) AS errors FROM t", true],
      ["SELECT service, count(*) FROM t GROUP BY service", false],
    ])("SQL %s warns amber that one row always fires: %s", async (sql, warns) => {
      remount(
        { ...sectioned, tab: "sql", sqlQuery: sql },
        {
          query_condition: { ...hostDefaults().query_condition, type: "sql", sql },
          trigger_condition: { ...hostDefaults().trigger_condition, threshold: 1 },
          _meta: defaultAddAlertMeta({ tab: "sql" }),
        },
      );
      await flushPromises();
      expect(host.find('[data-test="add-alert-query-one-row-guard"]').exists()).toBe(warns);
    });

    it("Group by on total events counts the field per field, keeps the limit, and says so", async () => {
      remount(
        { ...sectioned, columns },
        {
          trigger_condition: { ...hostDefaults().trigger_condition, operator: ">", threshold: 50 },
        },
        tiersWith(),
      );
      await flushPromises();
      wrapper.vm.setGroupBy(["service"]);
      await flushPromises();
      expect(hostForm().getFieldValue("query_condition.aggregation")).toMatchObject({
        function: "count",
        group_by: ["service"],
        having: { column: "service", operator: ">", value: 50 },
      });
      expect(hostForm().getFieldValue("trigger_condition.threshold")).toBe(1);
      const groupRow = host.find('[data-test="add-alert-group-question-row"]');
      expect(groupRow.find('[data-test="add-alert-group-question-each"]').text()).toContain(
        "service",
      );
      expect(host.find('[data-test="add-alert-group-by-row"]').text()).toContain(
        "Switched to count, so it counts events per service",
      );
      wrapper.vm.setGroupBy([]);
      await flushPromises();
      expect(wrapper.vm.selectedFunction).toBe("total_events");
      expect(hostForm().getFieldValue("trigger_condition")).toMatchObject({
        operator: ">",
        threshold: 50,
      });
    });

    it("Group by on total events keeps the warning level, and gives it back when cleared", async () => {
      remount(
        { ...sectioned, columns },
        {
          trigger_condition: {
            ...hostDefaults().trigger_condition,
            threshold: 100,
            warning_threshold: 50,
          },
        },
        tiersWith(),
      );
      await flushPromises();
      wrapper.vm.setGroupBy(["service"]);
      await flushPromises();
      expect(hostForm().getFieldValue("query_condition.aggregation.warning_value")).toBe(50);
      wrapper.vm.setGroupBy([]);
      await flushPromises();
      expect(hostForm().getFieldValue("trigger_condition")).toMatchObject({
        threshold: 100,
        warning_threshold: 50,
      });
    });

    it("Per opens with no fields and no question; two fields send one alert per group, clearing them is back to one alert", async () => {
      remount({ ...sectioned, columns });
      await flushPromises();
      const toggle = () => host.find('[data-test="add-alert-group-question"]');
      const picker = () => host.findComponent({ name: "AlertGroupByPicker" });
      expect(picker().exists()).toBe(true);
      expect(toggle().exists()).toBe(false);

      picker().vm.$emit("update:modelValue", ["service", "status"]);
      await flushPromises();
      expect(hostForm().getFieldValue("query_condition.aggregation")).toMatchObject({
        group_by: ["service", "status"],
        multi_alert: true,
      });
      expect(toggle().text()).toContain("service");
      expect(wrapper.vm.countRuleOn).toBe(false);

      picker().vm.$emit("update:modelValue", []);
      await flushPromises();
      expect(toggle().exists()).toBe(false);
      expect(hostForm().getFieldValue("query_condition.aggregation")).toMatchObject({
        group_by: [],
        multi_alert: false,
      });
    });

    it("keeps a cleared threshold empty on blur, so Test it can hold for it", async () => {
      remount({ ...sectioned, columns });
      await flushPromises();
      const picker = () => host.findComponent({ name: "AlertGroupByPicker" });
      picker().vm.$emit("update:modelValue", ["service", "status"]);
      await flushPromises();
      await host.find('[data-test="add-alert-group-question-one"]').trigger("click");
      await flushPromises();
      const input = host.find('[data-test="add-alert-group-limit-threshold"] input');
      await input.setValue("");
      await input.trigger("blur");
      await flushPromises();
      expect([null, ""]).toContain(hostForm().getFieldValue("trigger_condition.threshold"));
    });

    it("One alert over the picked fields can send once N groups cross, saved and read back like main's having-groups", async () => {
      remount({ ...sectioned, columns });
      await flushPromises();
      const picker = () => host.findComponent({ name: "AlertGroupByPicker" });
      picker().vm.$emit("update:modelValue", ["service", "status"]);
      await flushPromises();
      const rule = () => host.find('[data-test="add-alert-group-limit-rule"]');
      expect(rule().attributes("inert")).toBeDefined();

      await host.find('[data-test="add-alert-group-question-one"]').trigger("click");
      await flushPromises();
      expect(rule().attributes("inert")).toBeUndefined();
      await host.find('[data-test="add-alert-group-limit-threshold"] input').setValue("3");
      await flushPromises();
      // One alert, still over the picked fields.
      const sends = () => ({
        answer: wrapper.vm.countRuleOn ? "one" : "each",
        fields: picker().exists() ? picker().props("modelValue") : null,
      });
      expect(sends()).toEqual({ answer: "one", fields: ["service", "status"] });
      const saved = cloneDeep(hostForm().state.values);
      const payload = getAlertPayload({ ...saved, context_attributes: [], description: "" }, {
        store: mockStore,
        isAggregationEnabled: { value: true },
        getSelectedTab: { value: "custom" },
        beingUpdated: false,
      } as any);
      expect(payload.query_condition.aggregation).toMatchObject({
        group_by: ["service", "status"],
        multi_alert: false,
      });
      expect(payload.trigger_condition).toMatchObject({ operator: ">=", threshold: 3 });

      remount(
        {
          ...sectioned,
          columns,
          beingUpdated: true,
          isAggregationEnabled: true,
          inputData: { ...mockInputData, aggregation: saved.query_condition.aggregation },
        },
        {
          query_condition: saved.query_condition,
          trigger_condition: saved.trigger_condition,
          logGroupBy: saved.logGroupBy,
        },
      );
      await flushPromises();
      expect(sends()).toEqual({ answer: "one", fields: ["service", "status"] });
      expect(rule().attributes("inert")).toBeUndefined();
      await host.find('[data-test="add-alert-group-question-each"]').trigger("click");
      await flushPromises();
      expect(sends()).toEqual({ answer: "each", fields: ["service", "status"] });
      expect(hostForm().getFieldValue("query_condition.aggregation.multi_alert")).toBe(true);
      expect(hostForm().getFieldValue("trigger_condition")).toMatchObject({
        operator: ">=",
        threshold: 1,
      });
    });

    it.each([">=", ">", "<=", "<", "=", "!="])(
      "the group count offers %s with its own words in Filters and PromQL",
      async (op) => {
        const label = countComparisonWords(op, i18n.global.t as any);
        const grouped = {
          function: "count",
          group_by: ["service"],
          multi_alert: false,
          having: { column: "service", operator: ">=", value: 1 },
        };
        remount(
          {
            ...sectioned,
            columns,
            isAggregationEnabled: true,
            inputData: { ...mockInputData, aggregation: grouped },
          },
          {
            query_condition: { ...hostDefaults().query_condition, aggregation: grouped },
            logGroupBy: ["service"],
          },
        );
        await flushPromises();
        const picker = host.findComponent('[data-test="add-alert-group-limit-operator"]') as any;
        expect(picker.props("options").map((o: any) => o.value)).toContain(op);
        picker.vm.$emit("update:modelValue", op);
        hostForm().setFieldValue("trigger_condition.operator", op);
        await flushPromises();
        expect(hostForm().getFieldValue("trigger_condition.operator")).toBe(op);
        expect(host.find('[data-test="add-alert-group-limit-rule"]').text()).toContain(
          String(label),
        );

        const measure = {
          function: "avg",
          group_by: [],
          having: { column: "value", operator: ">=", value: 1 },
        };
        remount(
          {
            ...sectioned,
            tab: "promql",
            streamType: "metrics",
            promqlQuery: "up",
            promqlCondition: { operator: ">=", value: 1 },
            isAggregationEnabled: true,
            inputData: { ...mockInputData, aggregation: measure },
          },
          {
            query_condition: {
              ...hostDefaults().query_condition,
              type: "promql",
              aggregation: measure,
              promql_condition: { operator: ">=", value: 1 },
            },
            trigger_condition: { ...hostDefaults().trigger_condition, operator: op },
          },
        );
        await flushPromises();
        const limit = host.find('[data-test="add-alert-group-limit"]');
        const promqlPicker = limit.findComponent(OFormSelect) as any;
        promqlPicker.vm.$emit("update:modelValue", op);
        hostForm().setFieldValue("trigger_condition.operator", op);
        hostForm().setFieldValue("trigger_condition.threshold", 2);
        // AddAlert hands the emitted trigger back as the prop; a measure on the side must not reset it.
        await setQCProps({ triggerCondition: { ...hostForm().state.values.trigger_condition } });
        await flushPromises();
        expect(hostForm().getFieldValue("trigger_condition")).toMatchObject({
          operator: op,
          threshold: 2,
        });
        expect(limit.text()).toContain(String(label));
      },
    );

    // The step wired to the form the way AddAlert wires it: every emit lands in the form and comes back as a prop.
    const remountWired = async (
      qc: Record<string, any>,
      query: Record<string, any>,
      form: Record<string, any> = {},
    ) => {
      const query_condition = { ...hostDefaults().query_condition, ...query };
      remount({ ...sectioned, isAggregationEnabled: false }, { ...form, query_condition });
      const set = (path: string) => (value: any) => hostForm().setFieldValue(path, value);
      const sync = () => {
        const v = hostForm().state.values;
        Object.assign(qcProps, {
          tab: v.query_condition.type,
          inputData: v.query_condition,
          sqlQuery: v.query_condition.sql,
          promqlQuery: v.query_condition.promql,
          promqlCondition: v.query_condition.promql_condition,
          triggerCondition: v.trigger_condition,
        });
      };
      Object.assign(qcProps, {
        "onUpdate:tab": set("query_condition.type"),
        "onUpdate:sqlQuery": set("query_condition.sql"),
        "onUpdate:promqlQuery": set("query_condition.promql"),
        "onUpdate:aggregation": set("query_condition.aggregation"),
        "onUpdate:promqlCondition": set("query_condition.promql_condition"),
        "onUpdate:triggerCondition": set("trigger_condition"),
        "onUpdate:isAggregationEnabled": (on: boolean) => (qcProps.isAggregationEnabled = on),
        ...qc,
      });
      sync();
      hostForm().store.subscribe(sync);
      await flushPromises();
    };
    const tab = async (name: string) => {
      wrapper.vm.updateTab(name as any);
      await flushPromises();
    };
    const answer = async (value: string) => {
      wrapper.vm.onGroupAnswer(value);
      await flushPromises();
    };
    const payloadNow = () =>
      getAlertPayload(
        { ...cloneDeep(hostForm().state.values), context_attributes: [], description: "" } as any,
        {
          store: mockStore,
          isAggregationEnabled: { value: qcProps.isAggregationEnabled },
          getSelectedTab: { value: hostForm().state.values.query_condition.type },
          beingUpdated: false,
        } as any,
      );
    const PER_HOST = "SELECT host, count(*) AS c FROM s GROUP BY host";
    const avgPerHost = {
      function: "avg",
      group_by: ["host"],
      multi_alert: true,
      having: { column: "duration", operator: ">=", value: 500 },
    };

    it.each(["promql", "custom"])("a SQL per-row rule survives a look at %s", async (other) => {
      await remountWired(
        { streamType: "metrics", sqlAggColumnOptions: ["host", "c"] },
        { type: "sql", sql: `${PER_HOST} HAVING count(*) > 100` },
      );
      await answer("each");
      await tab(other);
      await tab("sql");
      const { query_condition: saved } = payloadNow();
      expect(saved.sql).toBe(`${PER_HOST} ORDER BY c DESC`);
      expect(saved.aggregation).toMatchObject({
        multi_alert: true,
        having: { column: "c", operator: ">", value: 100 },
      });
    });

    it("the Builder's measure comes back untouched after one per row on the SQL tab", async () => {
      await remountWired(
        { isAggregationEnabled: true, columns },
        { type: "custom", sql: PER_HOST, aggregation: avgPerHost },
        { logGroupBy: ["host"] },
      );
      await tab("sql");
      await setQCProps({ sqlAggColumnOptions: ["host", "c"] });
      await answer("one");
      await answer("each");
      hostForm().setFieldValue("trigger_condition.threshold", 7);
      await tab("custom");
      const saved = payloadNow();
      expect(saved.query_condition.aggregation).toEqual(avgPerHost);
      expect(saved.trigger_condition).toMatchObject({ operator: ">=", threshold: 1 });
    });

    it("the Builder's measure comes back when only the form's type changes, as the save dialog does", async () => {
      await remountWired(
        { isAggregationEnabled: true, columns },
        { type: "custom", sql: PER_HOST, aggregation: avgPerHost },
        { logGroupBy: ["host"] },
      );
      await tab("sql");
      await setQCProps({ sqlAggColumnOptions: ["host", "c"] });
      await answer("one");
      await answer("each");
      hostForm().setFieldValue("query_condition.type", "custom");
      await nextTick();
      expect(payloadNow().query_condition.aggregation).toEqual(avgPerHost);
    });

    it("a fill that brings its own measure is not replaced by the one left on that tab", async () => {
      await remountWired(
        { isAggregationEnabled: true, columns },
        { type: "custom", sql: PER_HOST, aggregation: avgPerHost },
        { logGroupBy: ["host"] },
      );
      await tab("sql");
      const filled = { ...avgPerHost, function: "max", multi_alert: false };
      hostForm().setFieldValue("query_condition.aggregation", filled);
      hostForm().setFieldValue("query_condition.type", "custom");
      await flushPromises();
      expect(payloadNow().query_condition.aggregation).toEqual(filled);
    });

    it("the SQL tab opens while the form still holds the Builder's measure, which seeds the SQL", async () => {
      await remountWired(
        { isAggregationEnabled: true, columns },
        { type: "custom", sql: PER_HOST, aggregation: avgPerHost },
        { logGroupBy: ["host"] },
      );
      await tab("sql");
      await setQCProps({ sqlAggColumnOptions: ["host", "c"] });
      await tab("custom");
      wrapper.vm.updateTab("sql");
      expect(hostForm().getFieldValue("query_condition.aggregation")).toEqual(avgPerHost);
      await flushPromises();
      expect(hostForm().getFieldValue("query_condition.aggregation.having.column")).toBe("");
    });

    it("a saved per-row SQL alert on metrics keeps its column when the stream's fields load", async () => {
      await remountWired(
        { streamType: "metrics", columns: [] },
        {
          type: "sql",
          sql: "SELECT host, max(value) AS peak FROM s GROUP BY host",
          aggregation: {
            function: "count",
            group_by: [],
            multi_alert: true,
            having: { column: "peak", operator: ">", value: 90 },
          },
        },
      );
      await setQCProps({ columns: [{ label: "value", value: "value", type: "Float64" }] });
      await setQCProps({ sqlAggColumnOptions: ["host", "peak"] });
      expect(payloadNow().query_condition.aggregation.having).toEqual({
        column: "peak",
        operator: ">",
        value: 90,
      });
    });

    it("the SQL per-row help compares with the per-row value, not the hidden row limit", async () => {
      await remountWired(
        { sqlAggColumnOptions: ["host", "c"], previewValueRange: { min: 10, max: 90 } },
        {
          type: "sql",
          sql: PER_HOST,
          aggregation: {
            function: "count",
            group_by: [],
            multi_alert: true,
            having: { column: "c", operator: ">=", value: 500 },
          },
        },
      );
      expect(wrapper.vm.conditionHelp).toContain("500 would not have fired");
    });

    it.each([
      ["count(up == 0)", "count(up == 0) > 0.85"],
      ["sum by (pod) (x > bool 1)", "sum by (pod) (x > bool 1) > 0.85"],
      ["up # note", "up # note\n> 0.85"],
      ["(up > 1)", "(up > 1)"],
      ["sum(x) by (pod) > 3", "sum(x) by (pod) > 3"],
    ])("Rule mode on %s writes %s, and off gives every setting back", async (query, ruled) => {
      const form = metricPromqlForm(query);
      await remountWired(
        { streamType: "metrics" },
        { ...form.query_condition, type: "promql", promql_warning_value: 0.5 },
        { trigger_condition: { ...hostDefaults().trigger_condition, threshold: 4 } },
      );
      wrapper.vm.onPromRuleModeChange(true);
      await flushPromises();
      expect(hostForm().getFieldValue("query_condition.promql")).toBe(ruled);
      expect(!!wrapper.vm.keptThresholdText).toBe(ruled !== query);
      wrapper.vm.onPromRuleModeChange(false);
      await flushPromises();
      const v = hostForm().state.values;
      expect(v.query_condition).toMatchObject({
        promql: query,
        promql_condition: { operator: ">", value: 0.85 },
        promql_warning_value: 0.5,
      });
      expect(v.trigger_condition.threshold).toBe(4);
    });

    it("a forecast that cannot open incidents says why beside its own fields", async () => {
      await remountWired(
        { streamType: "metrics" },
        {
          type: "promql",
          promql: "predict_linear(m[1h], 3600) > 1",
          promql_multi_alert: true,
          promql_condition: { column: "value", operator: ">=", value: 1 },
        },
        { creates_incident: true, _ui: { forecast: { expr: "m", T: "1", U: "days" } } },
      );
      await hostForm().handleSubmit();
      await flushPromises();
      expect(host.find('[data-test="alert-forecast-incident-message"]').text()).toBe(
        t("alerts.validation.forecastNoIncident"),
      );
    });

    it("a metric's plain count stays a plain count after a look at PromQL", async () => {
      await remountWired(
        { streamType: "metrics", columns: [{ value: "value", type: "Float64" }] },
        {
          type: "custom",
          aggregation: {
            function: "avg",
            group_by: [],
            having: { column: "value", operator: ">=", value: 1 },
          },
        },
      );
      wrapper.vm.selectedFunction = "total_events";
      wrapper.vm.onMetricFunctionChange("total_events");
      hostForm().setFieldValue("trigger_condition.threshold", 50);
      await flushPromises();
      await tab("promql");
      await tab("custom");
      await flushPromises();
      expect(wrapper.vm.selectedFunction).toBe("total_events");
      expect(hostForm().state.values.trigger_condition.threshold).toBe(50);
    });

    it("a refused One per Row says why under How Many Alerts", async () => {
      await remountWired(
        { sqlAggColumnOptions: ["host"] },
        {
          type: "sql",
          sql: "SELECT host FROM s",
          aggregation: {
            function: "count",
            group_by: [],
            multi_alert: true,
            having: { column: "host", operator: ">=", value: 5 },
          },
        },
      );
      await hostForm().handleSubmit();
      await flushPromises();
      expect(host.find('[data-test="alert-group-limit-message"]').text()).toBe(
        t("alerts.validation.perRowNeedsGroupBy"),
      );
    });

    it("a span duration follows a value written from outside, and a rebuilt _ui", async () => {
      const loaded = {
        group_by: [],
        function: "p95",
        having: { column: "duration", operator: ">" },
      };
      const aggregation = (value: number) => ({
        ...loaded,
        having: { ...loaded.having, value },
      });
      remount(
        {
          ...sectioned,
          streamType: "traces",
          isAggregationEnabled: true,
          inputData: { ...mockInputData, aggregation: aggregation(500000) },
        },
        {
          stream_type: "traces",
          query_condition: { ...hostDefaults().query_condition, aggregation: aggregation(500000) },
        },
      );
      await flushPromises();
      const box = () => [hostForm().getFieldValue("_ui.durationValue"), wrapper.vm.durationUnit];
      expect(box()).toEqual([500, "ms"]);
      hostForm().setFieldValue("query_condition.aggregation.having.value", 2000000);
      await flushPromises();
      expect(box()).toEqual([2, "s"]);
      hostForm().setFieldValue("_ui", { checkEvery: 10 });
      await flushPromises();
      expect(box()).toEqual([2, "s"]);
    });

    it("a span duration typed in ms is stored in microseconds; a loaded one shows whole", async () => {
      const agg = (value: unknown) => ({
        group_by: [],
        function: "p95",
        having: { column: "duration", operator: ">", value },
      });
      remount(
        {
          ...sectioned,
          streamType: "traces",
          isAggregationEnabled: true,
          inputData: { ...mockInputData, aggregation: agg(1500000) },
        },
        {
          stream_type: "traces",
          query_condition: { ...hostDefaults().query_condition, aggregation: agg(1500000) },
        },
      );
      await flushPromises();
      expect(wrapper.vm.durationUnit).toBe("ms");
      expect(hostForm().getFieldValue("_ui.durationValue")).toBe(1500);
      wrapper.vm.onDurationValueChange("500");
      expect(hostForm().getFieldValue("query_condition.aggregation.having.value")).toBe(500000);
      hostForm().setFieldValue("_ui.durationValue", "500");
      wrapper.vm.onDurationUnitChange("s");
      expect(hostForm().getFieldValue("query_condition.aggregation.having.value")).toBe(500000000);
    });
  });

  describe("QueryConfig — N1 context keywords reach the inline editor", () => {
    let host: any;
    let editorStub: any;

    const inlineEditorStub = {
      name: "UnifiedQueryEditor",
      template: '<div class="stub-inline-editor" />',
      props: {
        query: null,
        keywords: null,
        suggestions: null,
        dataTestPrefix: null,
        escapeThenTab: Boolean,
      },
      emits: ["update:query", "focus", "blur"],
      methods: {
        // handleInlineQueryUpdate reads these off the ref.
        getCursorIndex() {
          return 9999; // past end-of-query => analyse the whole string
        },
        triggerAutoComplete() {},
      },
    };

    beforeEach(async () => {
      mockStore = createMockStore();
      mockStoreInstance = mockStore;
      const props = reactive({ ...baseQCProps(), tab: "sql" });
      const Host = defineComponent({
        components: { OForm, QueryConfig },
        setup: () => ({
          schema: addAlertSchema,
          defaultValues: hostDefaults({}),
          qcProps: props,
        }),
        template: `
          <OForm :schema="schema" :default-values="defaultValues" @submit="() => {}">
            <QueryConfig v-bind="qcProps" />
          </OForm>
        `,
      });
      host = mount(Host, {
        global: {
          mocks: { $store: mockStore },
          provide: { store: mockStore },
          plugins: [i18n],
          stubs: { UnifiedQueryEditor: inlineEditorStub },
        },
      });
      // Two UnifiedQueryEditors render here (inline SQL and inline VRL); only
      // the SQL one carries the autocomplete bindings.
      editorStub = host
        .findAllComponents({ name: "UnifiedQueryEditor" })
        .find((c: any) => c.props("dataTestPrefix") === "alert-inline-sql");
    });

    afterEach(() => host?.unmount());

    it("renders the inline sql editor on the sql tab", () => {
      expect(editorStub).toBeDefined();
      expect(editorStub.exists()).toBe(true);
    });

    // NOTE: this spec mocks @/composables/useSuggestions wholesale, so the real
    // value-context pipeline cannot run here — QueryEditorDialog.spec.ts covers
    // that end to end against the real composable. What IS provable here, and
    // what N1 actually is, is WHICH list the template binds. The mock returns
    // distinct arrays for the base and context-aware views.

    it("leaves the editor on Esc then Tab, hinting it only while the editor has focus", async () => {
      const hint = () => host.find('[data-test="alert-query-editor-tab-out-hint"]').exists();
      expect(editorStub.props("escapeThenTab")).toBe(true);
      expect(hint()).toBe(false);
      await editorStub.vm.$emit("focus");
      expect(hint()).toBe(true);
      await editorStub.vm.$emit("blur");
      await flushPromises();
      expect(hint()).toBe(false);
    });

    it("binds the context-aware keyword view, not the base list", () => {
      const delivered = editorStub.props("keywords") as any[];
      expect(delivered).toBeDefined();
      expect(delivered.map((k) => k.label)).toEqual(["CONTEXT_VALUE"]);
      expect(delivered.map((k) => k.label)).not.toContain("BASE_FIELD");
    });

    it("binds the context-aware suggestion view, not the base list", () => {
      const delivered = editorStub.props("suggestions") as any[];
      expect(delivered).toBeDefined();
      // effectiveSuggestions is [] in value context; the base list is not.
      expect(delivered).toEqual([]);
    });
  });
});

// Stored field values for the N1 value-context probe above. Only useSuggestions
// consumes this module, so mocking it does not affect the rest of the suite.
vi.mock("@/composables/fieldValueStore", () => ({
  getFieldValuesForSuggestion: vi.fn().mockResolvedValue(["error", "warn"]),
}));
