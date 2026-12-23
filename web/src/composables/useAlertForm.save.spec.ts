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

// What useAlertForm saves once the real AddAlert drives it; the pure helpers are in useAlertForm.spec.ts.
import { toast } from "@/lib/feedback/Toast/useToast";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import AddAlert from "@/components/alerts/AddAlert.vue";
import store from "@/test/unit/helpers/store";
import i18n from "@/locales";
import alertsService from "@/services/alerts";
import anomalyDetectionService from "@/services/anomaly_detection";
import { normalizePrefill } from "@/utils/alerts/alertPrefill";
import { ALERT_PREFILL_KEY } from "@/utils/alerts/alertPrefillStorage";
import config from "@/aws-exports";
import { contextRegistry } from "@/composables/contextProviders";
import { buildPrefillFromAssistant } from "@/utils/alerts/prefill/fromAssistant";

const SERDE_COLUMN = "cost___serde_json__private__number";

const streamList = vi.hoisted(() => ({ ready: Promise.resolve() }));
vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStream: vi.fn().mockResolvedValue({
      schema: [
        { name: "level", type: "Utf8" },
        { name: "cost___serde_json__private__number", type: "Utf8" },
      ],
    }),
    getStreams: vi.fn(() => streamList.ready.then(() => ({ list: [{ name: "app_logs" }] }))),
  }),
}));
vi.mock("@/composables/useFunctions", () => ({
  default: () => ({ getAllFunctions: vi.fn().mockResolvedValue({ functions: [] }) }),
}));
const sqlParser = vi.hoisted(() => ({ ready: Promise.resolve() }));
vi.mock("@/composables/useParser", () => ({
  default: () => ({
    sqlParser: async () => {
      await sqlParser.ready;
      return { astify: vi.fn(() => ({ columns: [] })), parse: vi.fn(), sqlify: vi.fn() };
    },
  }),
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn(() => vi.fn()) }));
vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { search: vi.fn(() => Promise.resolve({ data: {} })) },
  });
});
vi.mock("@/services/alerts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      create_by_alert_id: vi.fn(() => Promise.resolve({ data: {} })),
      update_by_alert_id: vi.fn(() => Promise.resolve({ data: {} })),
      generate_sql: vi.fn(() => Promise.resolve({ data: { sql: "SELECT * FROM app_logs" } })),
      listByFolderId: vi.fn(() => Promise.resolve({ data: { list: [] } })),
    },
  });
});
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/services/reodotdev_analytics", () => ({ useReo: () => ({ track: vi.fn() }) }));

const route = vi.hoisted(() => ({
  value: { query: {} as Record<string, string>, params: {}, name: "addAlert", path: "/alerts/add" },
}));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => ({
    currentRoute: route,
    push: vi.fn(),
    replace: vi.fn(),
    resolve: () => ({ href: "" }),
  }),
  useRoute: () => route.value,
}));

// AlertSettings and QueryConfig stay real, so what they write to the form on load counts too.
const stubs = {
  QueryEditor: true,
  Advanced: true,
  PreviewAlert: true,
  CompareWithPast: true,
  AnomalyDetectionConfig: true,
  AnomalyAlerting: true,
  JsonEditor: true,
  InlineSelectFolderDropdown: true,
  OPageHeader: true,
};

const HOLD_INPUT = '[data-test="alert-settings-pending-period-input"]';

const savedAlert = (over: Record<string, unknown> = {}) => ({
  id: "alert-1",
  name: "errors_alert",
  stream_type: "logs",
  stream_name: "app_logs",
  is_real_time: false,
  pending_period_sec: 0,
  query_condition: {
    type: "custom",
    conditions: null,
    sql: "",
    promql: "",
    promql_condition: null,
    aggregation: null,
    vrl_function: "",
    multi_time_range: [],
  },
  trigger_condition: {
    period: 10,
    operator: ">=",
    frequency: 10,
    threshold: 3,
    silence: 10,
    frequency_type: "minutes",
    timezone: "UTC",
  },
  destinations: ["email"],
  context_attributes: {},
  description: "",
  row_template: "",
  row_template_type: "String",
  enabled: true,
  ...over,
});

const filterOn = (column: string) => ({
  version: 2,
  conditions: {
    filterType: "group",
    logicalOperator: "AND",
    groupId: "g1",
    conditions: [
      {
        filterType: "condition",
        id: "c1",
        logicalOperator: "AND",
        column,
        operator: "=",
        value: "error",
      },
    ],
  },
});

describe("useAlertForm in the alert page", () => {
  let wrapper: any;

  beforeEach(() => {
    route.value.query = {};
    streamList.ready = Promise.resolve();
    sqlParser.ready = Promise.resolve();
  });
  afterEach(() => {
    wrapper?.unmount();
    sessionStorage.clear();
    localStorage.clear();
    vi.clearAllMocks();
  });

  const open = async (props: Record<string, unknown> = {}, ownStubs = {}) => {
    wrapper = mount(AddAlert, {
      global: { provide: { store }, plugins: [i18n], stubs: { ...stubs, ...ownStubs } },
      props: {
        modelValue: {},
        isUpdated: false,
        destinations: [{ name: "email" }],
        ...props,
      } as any,
    });
    await flushPromises();
  };
  const openSaved = (over: Record<string, unknown> = {}) =>
    open({ isUpdated: true, modelValue: savedAlert(over) });
  const save = async () => {
    await wrapper.vm.form.handleSubmit();
    await flushPromises();
  };
  const updated = () => vi.mocked(alertsService.update_by_alert_id).mock.calls.at(-1)?.[1] as any;

  it.each([
    [300, "5"],
    [7200, "2"],
  ])("shows and saves the %i s hold an assistant draft carries", async (seconds, shown) => {
    const isEnterprise = config.isEnterprise;
    onTestFinished(() => {
      config.isEnterprise = isEnterprise;
    });
    config.isEnterprise = "true";
    route.value.query = { prefill: "assistant" };
    const base = savedAlert({ name: "ai_alert" });
    const proposal = {
      ...base,
      pending_period_sec: seconds,
      query_condition: { type: "custom", conditions: filterOn("level") },
    };
    sessionStorage.setItem(
      ALERT_PREFILL_KEY,
      JSON.stringify(
        normalizePrefill(buildPrefillFromAssistant(proposal as any, "errors in app_logs")),
      ),
    );
    await open();
    await vi.waitFor(() => expect(wrapper.vm.formData.name).toBe("ai_alert"));
    await flushPromises();

    // Teleported into its section, so it is read from the DOM rather than the component tree.
    const hold = wrapper.element.querySelector(HOLD_INPUT);
    expect((hold.matches("input") ? hold : hold.querySelector("input")).value).toBe(shown);
    await save();
    const sent = vi.mocked(alertsService.create_by_alert_id).mock.calls[0][1] as any;
    expect(sent.pending_period_sec).toBe(seconds);
  });

  describe("a panel prefill still loading the stream list", () => {
    const sql = 'SELECT count(*) AS "zo_sql_val" FROM "app_logs"';
    let release: () => void;

    const openHeld = async () => {
      route.value.query = { prefill: "panel" };
      sessionStorage.setItem(
        ALERT_PREFILL_KEY,
        JSON.stringify(
          normalizePrefill({
            source: "panel",
            sourceLabel: "Unnamed Panel",
            name: "Alert_from_Unnamed_Panel",
            streamType: "logs",
            streamName: "app_logs",
            queryType: "sql",
            sql,
          } as any),
        ),
      );
      streamList.ready = new Promise<void>((resolve) => (release = resolve));
      // The real header, so its name field sends what a keystroke, Enter and Escape really send.
      await open({}, { OPageHeader: false });
      expect(wrapper.vm.isLoadingPrefill).toBe(true);
    };
    const NAME = '[data-test="add-alert-header-title';
    const editName = async (...typed: string[]) => {
      await wrapper.find(`${NAME}-trigger"]`).trigger("click");
      for (const value of typed) await wrapper.find(`${NAME}-input"]`).setValue(value);
      return wrapper.find(`${NAME}-input"]`);
    };
    const finish = async () => {
      release();
      await vi.waitFor(() => expect(wrapper.vm.isLoadingPrefill).toBe(false));
      await flushPromises();
    };

    it("locks everything but the header until it loads, Save included", async () => {
      const body = () => wrapper.find('[data-test="add-alert-form-body"]');
      const save = () => wrapper.find('[data-test="add-alert-submit-btn"]');
      await openHeld();
      expect(body().attributes("inert")).toBeDefined();
      expect(save().attributes("aria-disabled")).toBe("true");
      expect(body().element.contains(wrapper.find(`${NAME}-trigger"]`).element)).toBe(false);
      wrapper.vm.updateDestinations(["email"]);
      await wrapper.vm.saveAlert();
      await flushPromises();
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();

      await finish();
      expect(body().attributes("inert")).toBeUndefined();
      expect(save().attributes("aria-disabled")).not.toBe("true");
      await wrapper.vm.saveAlert();
      await vi.waitFor(() => expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1));
      const sent = vi.mocked(alertsService.create_by_alert_id).mock.calls[0][1] as any;
      expect(sent.query_condition).toMatchObject({ type: "sql", sql });
    });

    it("keeps a name the user typed while it loads", async () => {
      await openHeld();
      await editName("typed_alert");
      await finish();
      expect(wrapper.vm.formData).toMatchObject({
        name: "typed_alert",
        stream_type: "logs",
        stream_name: "app_logs",
        query_condition: { type: "sql", sql },
      });
    });

    it("names the alert after the prefill when the name was left alone", async () => {
      await openHeld();
      await finish();
      expect(wrapper.vm.formData).toMatchObject({
        name: "Alert_from_Unnamed_Panel",
        stream_name: "app_logs",
        query_condition: { type: "sql", sql },
      });
    });

    it("keeps the destination, description and silence set while it loads", async () => {
      await openHeld();
      wrapper.vm.updateDestinations(["email"]);
      wrapper.vm.updateDescription("Watch the panel");
      wrapper.vm.setF("trigger_condition.silence", 45);
      await finish();
      expect(wrapper.vm.formData).toMatchObject({
        name: "Alert_from_Unnamed_Panel",
        destinations: ["email"],
        description: "Watch the panel",
        trigger_condition: { silence: 45 },
        stream_type: "logs",
        stream_name: "app_logs",
        query_condition: { type: "sql", sql },
      });
    });

    it("keeps the builder when Realtime is picked while it loads", async () => {
      await openHeld();
      await wrapper.vm.onAlertTypePick("true");
      await finish();
      expect(wrapper.vm.formData).toMatchObject({
        is_real_time: "true",
        query_condition: { type: "custom" },
      });
    });

    it.each([
      ["typed then Escaped", ["typed_alert"], "Escape"],
      ["typed then cleared", ["typed_alert", ""], "Enter"],
    ])("takes the prefill's name when a name was %s", async (_, typed, key) => {
      await openHeld();
      const input = await editName(...typed);
      await input.trigger("keydown", { key });
      expect(wrapper.vm.formData.name).toBe("app_logs_alert");
      await finish();
      expect(wrapper.vm.formData.name).toBe("Alert_from_Unnamed_Panel");
    });

    it("takes the prefill's name when the cleared name is still being edited", async () => {
      await openHeld();
      await editName("typed_alert", "");
      await finish();
      expect(wrapper.vm.formData.name).toBe("Alert_from_Unnamed_Panel");
    });

    it.each([
      ["Escaped", ["typed_alert"], "Escape"],
      ["cleared", ["typed_alert", ""], "Enter"],
    ])("takes the prefill's name when typing is %s after it loads", async (_, typed, key) => {
      await openHeld();
      const input = await editName(...typed);
      await finish();
      await input.trigger("keydown", { key });
      await flushPromises();
      expect(wrapper.vm.formData.name).toBe("Alert_from_Unnamed_Panel");
    });

    it("keeps a name committed after it loads", async () => {
      await openHeld();
      const input = await editName("typed_alert");
      await finish();
      await input.trigger("blur");
      await flushPromises();
      expect(wrapper.vm.formData.name).toBe("typed_alert");
    });

    it("keeps a committed name when a later edit is Escaped", async () => {
      await openHeld();
      await (await editName("typed_alert")).trigger("blur");
      await (await editName("typed_alert_2")).trigger("keydown", { key: "Escape" });
      await finish();
      expect(wrapper.vm.formData.name).toBe("typed_alert");
    });
  });

  describe("a prefill that finishes loading", () => {
    const hold = (gate: { ready: Promise<void> }) => {
      let settle!: { resolve: () => void; reject: (reason: unknown) => void };
      gate.ready = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
      return settle;
    };
    // Only a threshold on raw SQL waits for the parser too.
    const openPrefilled = (needsParser = false) => {
      route.value.query = { prefill: "panel" };
      sessionStorage.setItem(
        ALERT_PREFILL_KEY,
        JSON.stringify(
          normalizePrefill({
            source: "panel",
            sourceLabel: "Unnamed Panel",
            streamType: "logs",
            streamName: "app_logs",
            queryType: "sql",
            sql: 'SELECT count(*) AS "zo_sql_val" FROM "app_logs"',
            meta: needsParser
              ? { sqlHaving: { column: "zo_sql_val", operator: ">", value: 5 } }
              : undefined,
          } as any),
        ),
      );
      return open();
    };
    const watchContext = () => {
      const register = vi.spyOn(contextRegistry, "register");
      const setActive = vi.spyOn(contextRegistry, "setActive");
      onTestFinished(() => {
        register.mockRestore();
        setActive.mockRestore();
      });
      return { register, setActive };
    };

    describe.each([
      ["the stream list", streamList, "resolve", "success"],
      ["the SQL parser", sqlParser, "resolve", "success"],
      ["the SQL parser, which fails,", sqlParser, "reject", "error"],
    ] as const)("after waiting for %s", (_, gate, how, variant) => {
      it("toasts and offers the alert to the assistant while the page is open", async () => {
        const { setActive } = watchContext();
        const wait = hold(gate);
        await openPrefilled(gate === sqlParser);
        expect(wrapper.vm.isLoadingPrefill).toBe(true);
        expect(toast).not.toHaveBeenCalled();
        expect(setActive).not.toHaveBeenCalledWith("alerts");
        wait[how](new Error("late") as never);
        await vi.waitFor(() =>
          expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant })),
        );
        await vi.waitFor(() => expect(setActive).toHaveBeenCalledWith("alerts"));
      });

      it("does neither once the user has left", async () => {
        const { register, setActive } = watchContext();
        const wait = hold(gate);
        await openPrefilled(gate === sqlParser);
        expect(wrapper.vm.isLoadingPrefill).toBe(true);
        wrapper.unmount();
        register.mockClear();
        setActive.mockClear();
        wait[how](new Error("late") as never);
        await flushPromises();
        await flushPromises();
        expect(toast).not.toHaveBeenCalled();
        expect(register).not.toHaveBeenCalled();
        expect(setActive).not.toHaveBeenCalled();
      });
    });

    it("does not load the anomaly the user moved on to", async () => {
      const get = vi.spyOn(anomalyDetectionService, "get").mockResolvedValue({ data: {} } as any);
      onTestFinished(() => {
        get.mockRestore();
        route.value.params = {};
      });
      const wait = hold(streamList);
      await openPrefilled();
      wrapper.unmount();
      route.value.params = { anomaly_id: "anom-1" };
      wait.resolve();
      await flushPromises();
      await flushPromises();
      expect(get).not.toHaveBeenCalled();
    });

    it("leaves the assistant with the form that replaced it", async () => {
      const { setActive } = watchContext();
      const wait = hold(streamList);
      await openPrefilled();
      wrapper.unmount();
      route.value.query = {};
      await open();
      wait.resolve();
      await vi.waitFor(() => expect(setActive).toHaveBeenCalledWith("alerts"));
      await flushPromises();
      expect(setActive.mock.calls.filter(([key]) => key === "alerts")).toHaveLength(1);
      expect(setActive).toHaveBeenLastCalledWith("alerts");
      expect(toast).not.toHaveBeenCalled();
    });
  });

  describe.each(["create_by_alert_id", "update_by_alert_id"] as const)(
    "alert save %s",
    (method) => {
      it.each([
        ["outage", { error_code: "authz_unavailable", message: "down" }, ["loading"]],
        ["ordinary failure", { message: "busy" }, ["loading", "error"]],
      ])("dismisses the loading toast on %s", async (_, data, variants) => {
        if (method === "update_by_alert_id") {
          await openSaved();
        } else {
          await open({ modelValue: savedAlert({ id: undefined, name: "" }) });
          wrapper.vm.form.setFieldValue("name", "new_alert");
          await flushPromises();
        }
        const dismiss = Object.assign(vi.fn(), { id: "saving" });
        vi.mocked(toast).mockClear().mockReturnValueOnce(dismiss);
        vi.mocked(alertsService[method]).mockRejectedValueOnce({ response: { status: 503, data } });
        await save();
        expect(alertsService[method]).toHaveBeenCalledTimes(1);
        expect(dismiss).toHaveBeenCalledTimes(1);
        expect(vi.mocked(toast).mock.calls.map(([o]) => o.variant)).toEqual(variants);
      });
    },
  );

  it("takes the filled-in SQL out again when the SQL tab was only looked at", async () => {
    await openSaved({
      query_condition: { ...savedAlert().query_condition, conditions: filterOn("level") },
    });
    const sql = () => wrapper.vm.formData.query_condition.sql;
    wrapper.vm.form.setFieldValue("query_condition.type", "sql");
    await vi.waitFor(() => expect(sql()).toBe("SELECT _timestamp FROM app_logs"));
    wrapper.vm.form.setFieldValue("query_condition.type", "custom");
    await flushPromises();
    await save();
    expect(updated().query_condition.sql).toBe("");
  });

  it("keeps filled-in SQL the user changed when they leave the SQL tab", async () => {
    await openSaved({
      query_condition: { ...savedAlert().query_condition, conditions: filterOn("level") },
    });
    const sql = () => wrapper.vm.formData.query_condition.sql;
    wrapper.vm.form.setFieldValue("query_condition.type", "sql");
    await vi.waitFor(() => expect(sql()).toBe("SELECT _timestamp FROM app_logs"));
    wrapper.vm.form.setFieldValue("query_condition.sql", "SELECT _timestamp FROM app_logs ");
    wrapper.vm.form.setFieldValue("query_condition.type", "custom");
    await flushPromises();
    expect(sql()).toBe("SELECT _timestamp FROM app_logs ");
  });

  it.each(["0 0 9 * * * *", "0 0 9 * * 1-5", "0 0 9 * * SUN", " @daily "])(
    "saves an untouched alert on the cron %s as it was",
    async (cron) => {
      await openSaved({
        trigger_condition: { ...savedAlert().trigger_condition, frequency_type: "cron", cron },
      });
      await save();
      expect(updated().trigger_condition.cron).toBe(cron);
    },
  );

  it("saves a filter on a column the field picker hides", async () => {
    await openSaved({
      query_condition: { ...savedAlert().query_condition, conditions: filterOn(SERDE_COLUMN) },
    });
    await save();
    expect(JSON.stringify(updated()?.query_condition.conditions)).toContain(SERDE_COLUMN);
  });

  it("keeps an aggregation added in the JSON when the server refuses that save", async () => {
    await openSaved();
    vi.mocked(alertsService.update_by_alert_id).mockRejectedValueOnce({
      response: { status: 500 },
    });
    wrapper.vm.streams.logs = [{ name: "app_logs" }];
    const json = wrapper.vm.jsonEditorData;
    const aggregation = {
      function: "avg",
      group_by: [],
      having: { column: "level", operator: ">", value: 5 },
    };
    await wrapper.vm.saveAlertJson(
      JSON.stringify({ ...json, query_condition: { ...json.query_condition, aggregation } }),
    );
    await flushPromises();
    expect(wrapper.vm.validationErrors).toEqual([]);
    expect(updated().query_condition.aggregation).toMatchObject(aggregation);

    expect(wrapper.vm.getAlertPayload().query_condition.aggregation).toMatchObject(aggregation);
  });
});
