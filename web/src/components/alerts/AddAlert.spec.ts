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

// ── AddAlert orchestrator (OForm + Zod owner pattern) ────────────────────────
// Behaviour-first spec. The wizard OWNS the ONE <OForm>; these tests drive the
// real form (form.handleSubmit) and assert schema-gated block-on-invalid + the
// EXACT save payload (Rule ④). Heavy step children are stubbed (the form is the
// single source of truth, so the save chain doesn't depend on their markup); the
// composed schema still validates from the seeded form values + default `_meta`.

import { flushPromises, mount } from "@vue/test-utils";
import { describe, it, expect, vi, afterEach, beforeEach, onTestFinished } from "vitest";
import { defineComponent, h, nextTick, ref } from "vue";
import AddAlert from "@/components/alerts/AddAlert.vue";
import alertsService from "@/services/alerts";
import searchService from "@/services/search";
import { toast } from "@/lib/feedback/Toast/useToast";
import anomalyDetectionService from "@/services/anomaly_detection";
import store from "@/test/unit/helpers/store";
import config from "@/aws-exports";
import { b64EncodeUnicode } from "@/utils/zincutils";
import router from "@/test/unit/helpers/router";
import i18n from "@/locales";
import { generateWhereClause } from "@/utils/alerts/alertQueryBuilder";
import * as breakpointModule from "@/composables/useBreakpoint";
import autoresolveService from "@/services/autoresolve";
import { queryClient } from "@/composables/query/queryClient";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { autoresolveSummary } from "@/test/unit/helpers/alertAutoResolve";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";

const testLgUp = (breakpointModule as any).testLgUp;

// Shared so the SQL → stream-name sync tests can parse a FROM clause and fail a
// stream lookup; the defaults match the old per-call mocks.
const { getStreamMock, sqlParseMock } = vi.hoisted(() => ({
  getStreamMock: vi.fn(),
  sqlParseMock: vi.fn(),
}));
const STREAM_SCHEMA = {
  schema: [
    { name: "field1", type: "string" },
    { name: "field2", type: "int" },
  ],
};
getStreamMock.mockResolvedValue(STREAM_SCHEMA);

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStream: getStreamMock,
    getStreams: vi.fn().mockResolvedValue({ list: [] }),
  }),
}));

vi.mock("@/composables/useFunctions", () => ({
  default: () => ({ getAllFunctions: vi.fn().mockResolvedValue({ functions: [] }) }),
}));

vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  // Save validates scheduled SQL against the backend; a valid query answers with no error.
  return overlayServiceMock(await importOriginal(), {
    default: { search: vi.fn(() => Promise.resolve({ data: {} })) },
  });
});

vi.mock("@/composables/useParser", () => ({
  default: () => ({
    sqlParser: async () => ({
      astify: vi.fn(() => ({ columns: [] })),
      parse: sqlParseMock,
      sqlify: vi.fn(),
    }),
  }),
}));

// NOTE: `cron-parser` is deliberately NOT mocked. It is a pure, fast library and
// the cron save gate below asserts real interval math. (There used to be a
// `{ default: { parseExpression: vi.fn() } }` mock here — stale: queryUtils calls
// `CronExpressionParser.parse`, so the mock made EVERY expression, valid or not,
// throw "Invalid cron expression". queryUtils.spec.ts uses the real parser too.)

vi.mock("@/utils/zincutils", async () => {
  const actual: any = await vi.importActual("@/utils/zincutils");
  return {
    ...actual,
    getUUID: vi.fn(() => "mock-uuid"),
    getTimezonesByOffset: vi.fn(() => Promise.resolve(["UTC"])),
  } as any;
});

// Toast returns a dismiss fn (loading toast). No-op in tests.
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn(() => vi.fn()) }));

vi.mock("@/services/alerts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      create_by_alert_id: vi.fn(() =>
        Promise.resolve({ data: { code: 200, message: "Alert saved" } }),
      ),
      update_by_alert_id: vi.fn(() => Promise.resolve({ data: { success: true } })),
      generate_sql: vi.fn(() => Promise.resolve({ data: { sql: "SELECT * FROM test" } })),
      validateComposite: vi.fn(() =>
        Promise.resolve({
          data: {
            valid: true,
            canonical_expression: "({id-a} && {id-b})",
            children: [],
            warnings: [],
            errors: [],
            result: true,
            result_level: "critical",
          },
        }),
      ),
      listByFolderId: vi.fn(() => Promise.resolve({ data: { list: [] } })),
    },
  });
});

vi.mock("@/services/anomaly_detection", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      get: vi.fn(),
      create: vi.fn(() => Promise.resolve({ data: { id: "anom-1" } })),
      update: vi.fn(() => Promise.resolve({ data: { id: "anom-1" } })),
      triggerTraining: vi.fn(() => Promise.resolve({})),
    },
  });
});

// Desktop unless a test narrows it; `testLgUp` drives every useBreakpoint consumer at once.
vi.mock("@/composables/useBreakpoint", async () => {
  const { computed, ref } = await import("vue");
  const lgUp = ref(true);
  const breakpoint = {
    isMobile: computed(() => false),
    isTablet: computed(() => !lgUp.value),
    isDesktop: computed(() => lgUp.value),
    mdUp: computed(() => true),
    lgUp: computed(() => lgUp.value),
  };
  return { default: () => breakpoint, testLgUp: lgUp };
});

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/services/reodotdev_analytics", () => ({ useReo: () => ({ track: vi.fn() }) }));

const stubs = {
  QueryConfig: true,
  AlertSettings: true,
  CompareWithPast: true,
  Advanced: true,
  PreviewAlert: true,
  AlertSummary: true,
  // Custom stub exposing validate() so the template ref (anomalyStep2Ref) the
  // orchestrator calls during saveAnomalyDetection resolves truthy.
  AnomalyDetectionConfig: {
    name: "AnomalyDetectionConfigStub",
    props: ["previewSql"],
    template: "<div />",
    methods: {
      async validate() {
        return true;
      },
    },
  },
  AnomalyAlerting: true,
  AnomalySummary: true,
  AnomalyDataPreview: true,
  JsonEditor: true,
  InlineSelectFolderDropdown: true,
  OPageHeader: true,
};

const mountAlert = (props: Record<string, any> = {}, options: Record<string, any> = {}) =>
  mount(AddAlert, {
    global: { provide: { store }, plugins: [i18n, router], stubs },
    props,
    ...options,
  });

/** Seed a complete, valid scheduled-custom alert into the ONE form. */
const seedValidScheduled = (form: any) => {
  form.setFieldValue("name", "test_alert");
  form.setFieldValue("stream_type", "logs");
  form.setFieldValue("stream_name", "_rundata");
  form.setFieldValue("destinations", ["dest1"]);
  form.setFieldValue("query_condition.type", "custom");
  form.setFieldValue("trigger_condition", {
    period: 10,
    operator: ">=",
    frequency: 10,
    cron: "",
    threshold: 3,
    silence: 10,
    frequency_type: "minutes",
    timezone: "UTC",
  });
};

describe("AddAlert (OForm owner)", () => {
  let wrapper: any;

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    vi.clearAllMocks();
  });

  describe("schema-gated save (block-on-invalid)", () => {
    it("blocks save when required fields are empty and does NOT call the create service", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;

      await form.handleSubmit();
      await flushPromises();

      expect(form.state.isValid).toBe(false);
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
    });

    it("blocks save when the name is missing and there is nothing to auto-name it after", async () => {
      // With no stream chosen the generator has nothing to say, so the name
      // stays genuinely empty and the schema rule is what stops the save.
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("stream_name", "");
      form.setFieldValue("name", "");

      await form.handleSubmit();
      await flushPromises();

      expect(form.state.isValid).toBe(false);
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
    });

    it("auto-names a cleared alert rather than blocking, once a stream is chosen", async () => {
      // A create-mode alert can no longer reach save nameless: clearing the
      // field re-arms the generator, which fills it from the stream. The schema
      // rule above is the backstop for the case where it has nothing to offer.
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("name", "");
      await flushPromises();

      expect(form.state.values.name).toBe("_rundata_alert");
    });

    // A direct load of /alerts/add, or a list left on a search, has no folder rows in the store.
    it("auto-names after a name the folder does not hold yet, reading the folder once", async () => {
      vi.mocked(alertsService.listByFolderId).mockResolvedValueOnce({
        data: { list: [{ name: "_rundata_alert" }, { name: "_rundata_alert_2" }] },
      } as any);
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("name", "");
      await flushPromises();

      expect(form.state.values.name).toBe("_rundata_alert_3");
      const folderReads = vi
        .mocked(alertsService.listByFolderId)
        .mock.calls.filter((call) => call[6] === "default");
      expect(folderReads).toHaveLength(1);
    });

    it("does not read the folder's alerts to name an alert being edited", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          name: "saved_alert",
          stream_type: "logs",
          stream_name: "_rundata",
          is_real_time: false,
          query_condition: { type: "custom", conditions: [], sql: "", promql: "" },
          trigger_condition: {
            period: 10,
            operator: ">=",
            frequency: 10,
            threshold: 3,
            silence: 10,
            frequency_type: "minutes",
            timezone: "UTC",
          },
          destinations: ["dest1"],
          enabled: true,
        },
      });
      await flushPromises();

      expect(wrapper.vm.form.state.values.name).toBe("saved_alert");
      expect(alertsService.listByFolderId).not.toHaveBeenCalled();
    });

    it.each([
      ["before a stream gives it one", false, "", "Click to rename this alert"],
      [
        "while the name is generated",
        true,
        "",
        "Click to rename. Until you do, this name follows your configuration. Leave it empty to get the generated name back.",
      ],
      [
        "once the user has named it",
        true,
        "my_alert",
        "Click to rename this alert. Leave it empty to use the generated name.",
      ],
    ])(
      "offers the generated name back in the title hint only when there is one, %s",
      async (_case, seeded, name, expected) => {
        wrapper = mountAlert(
          {},
          {
            global: {
              provide: { store },
              plugins: [i18n, router],
              stubs: { ...stubs, OPageHeader: { template: "<div><slot name='title' /></div>" } },
            },
          },
        );
        await flushPromises();
        if (seeded) seedValidScheduled(wrapper.vm.form);
        wrapper.vm.form.setFieldValue("name", name);
        await flushPromises();

        expect(wrapper.findComponent({ name: "OFormInlineEdit" }).props("editHint")).toBe(expected);
      },
    );

    it("blocks save when the name contains unsupported characters (§4 restore)", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("name", "bad name"); // space is unsupported

      await form.handleSubmit();
      await flushPromises();

      expect(form.state.isValid).toBe(false);
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
    });

    it("saves an alert with no destination", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("destinations", []);

      await form.handleSubmit();
      await flushPromises();

      expect(form.state.isValid).toBe(true);
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      expect((alertsService.create_by_alert_id as any).mock.calls[0][1].destinations).toEqual([]);
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "success",
          message: i18n.global.t("alerts.messages.alertSavedNoDestination"),
        }),
      );
    });
  });

  describe("runbook URL", () => {
    it("saves the trimmed link with the alert", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("runbook_url", "  https://wiki.example.com/runbooks/checkout ");

      await form.handleSubmit();
      await flushPromises();

      expect(vi.mocked(alertsService.create_by_alert_id).mock.calls[0][1]).toMatchObject({
        runbook_url: "https://wiki.example.com/runbooks/checkout",
      });
    });

    it("blocks the save on a link the server would refuse", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("runbook_url", "wiki/runbooks/checkout");

      await form.handleSubmit();
      await flushPromises();

      expect(form.state.isValid).toBe(false);
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
    });
  });

  // The pre-save gates that are NOT schema rules — re-homed from the old
  // QueryConfig.validate() into useAlertForm.runImperativeQueryChecks (run at
  // the top of onSubmit, i.e. only after the composed schema passes). Same
  // toast messages as pre-migration.
  describe("imperative query-text gates (runImperativeQueryChecks)", () => {
    it("blocks a SQL save when the SQL query is empty", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", "");

      await form.handleSubmit();
      await flushPromises();

      // The schema passes (query text is not a schema rule) …
      expect(form.state.isValid).toBe(true);
      // … but the imperative gate blocks the save with the same toast.
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ message: "SQL query cannot be empty." }),
      );
    });

    // Save is clicked straight from the editor: the blur check has not run yet,
    // so save itself must validate the SQL it is about to send.
    it("blocks a SQL save when the backend rejects the SQL being saved", async () => {
      vi.mocked(searchService.search).mockReturnValueOnce(
        Promise.reject({ response: { data: { message: "Invalid syntax" } } }) as any,
      );
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", 'SELECT count(*) FROM "logs" WHERE');

      await form.handleSubmit();
      await flushPromises();

      expect(vi.mocked(searchService.search).mock.calls[0][0]).toMatchObject({
        validate: true,
        query: { query: { sql: 'SELECT count(*) FROM "logs" WHERE' } },
      });
      expect(wrapper.vm.sqlQueryErrorMsg).toBe("Invalid syntax");
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "Please fix the SQL error before saving.",
        }),
      );
    });

    it("saves once the current SQL validates, even if an older check left an error", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", 'SELECT count(*) FROM "logs"');
      wrapper.vm.sqlQueryErrorMsg = "Invalid syntax";

      await form.handleSubmit();
      await flushPromises();

      expect(wrapper.vm.sqlQueryErrorMsg).toBe("");
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });

    // An org that encodes SQL marks the request base64; plain SQL there is a 400 on every Save.
    it("sends the save-time SQL check base64-encoded when the org encodes SQL", async () => {
      const previous = store.state.zoConfig.sql_base64_enabled;
      store.state.zoConfig.sql_base64_enabled = true;
      onTestFinished(() => {
        store.state.zoConfig.sql_base64_enabled = previous;
      });
      const sql = "SELECT count(*) AS n FROM \"logs\" WHERE msg = 'é'";
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", sql);

      await form.handleSubmit();
      await flushPromises();

      const request = vi.mocked(searchService.search).mock.calls.at(-1)![0] as any;
      expect(request.query.encoding).toBe("base64");
      expect(request.query.query.sql).toBe(b64EncodeUnicode(sql));
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });

    it("sends SQL it cannot encode unflagged, not plain text under a base64 flag", async () => {
      const previous = store.state.zoConfig.sql_base64_enabled;
      store.state.zoConfig.sql_base64_enabled = true;
      onTestFinished(() => {
        store.state.zoConfig.sql_base64_enabled = previous;
      });
      // A lone surrogate cannot be URI-encoded, so b64EncodeUnicode returns null.
      const sql = "SELECT count(*) AS n FROM \"logs\" WHERE msg = '\uD800'";
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", sql);

      await form.handleSubmit();
      await flushPromises();

      const request = vi.mocked(searchService.search).mock.calls.at(-1)![0] as any;
      expect(request.query).not.toHaveProperty("encoding");
      expect(request.query.query.sql).toBe(sql);
    });

    // The editor stays live while Save waits on the backend check.
    it("re-checks SQL edited while its save-time check is pending, and saves only checked text", async () => {
      let answerFirst: (value: unknown) => void = () => {};
      // An implementation, not queued once-values: an unused one would leak into later tests.
      vi.mocked(searchService.search).mockImplementation((({ query }: any) =>
        query.query.sql.endsWith("WHERE")
          ? Promise.reject({ response: { data: { message: "Invalid syntax" } } })
          : new Promise((resolve) => (answerFirst = resolve))) as any);
      onTestFinished(() => {
        vi.mocked(searchService.search).mockImplementation((() =>
          Promise.resolve({ data: {} })) as any);
      });
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", 'SELECT count(*) FROM "logs"');

      const saving = form.handleSubmit();
      await vi.waitFor(() => expect(searchService.search).toHaveBeenCalledTimes(1));
      form.setFieldValue("query_condition.sql", 'SELECT count(*) FROM "logs" WHERE');
      answerFirst({ data: {} });
      await saving;
      await flushPromises();

      expect(vi.mocked(searchService.search).mock.calls[1][0]).toMatchObject({
        query: { query: { sql: 'SELECT count(*) FROM "logs" WHERE' } },
      });
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
    });

    it("blocks a PromQL save when the PromQL query is empty", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "promql");
      form.setFieldValue("query_condition.promql", "");

      await form.handleSubmit();
      await flushPromises();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ message: "PromQL query cannot be empty." }),
      );
    });

    // The measure-column rule is SCHEMA-owned (QueryConfig.schema.ts), not an
    // imperative toast — that is what lets the name-bound <OFormSelect> paint
    // itself red (it derives `:error` from the field's own errors). So these
    // assert the FIELD ERROR, not a toast, and must seed `_meta` (QueryConfig is
    // stubbed here, so nothing bridges the discriminators in).
    const seedMeasureAggregation = (form: any, column: string) => {
      form.setFieldValue("query_condition.type", "custom");
      form.setFieldValue("query_condition.aggregation", {
        function: "avg",
        group_by: [],
        having: { column, operator: ">=", value: 10 },
      });
      form.setFieldValue("_meta.selectedFunction", "avg");
      form.setFieldValue("_meta.aggregationEnabled", true);
    };

    it("blocks a custom measure save when the aggregation column is empty", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      seedMeasureAggregation(form, "");
      wrapper.vm.isAggregationEnabled = true;

      await form.handleSubmit();
      await flushPromises();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(form.state.isValid).toBe(false);
      // The error lands on the exact path both the logs and the metrics
      // <OFormSelect> bind, so the field renders it (red border + message).
      const errors = form.getFieldMeta("query_condition.aggregation.having.column")?.errors ?? [];
      expect(errors.map((e: any) => e?.message ?? e)).toContain(
        "Column is required when using an aggregate function.",
      );
    });

    it("blocks a custom measure save when the aggregation column is only whitespace", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      seedMeasureAggregation(form, "   ");
      wrapper.vm.isAggregationEnabled = true;

      await form.handleSubmit();
      await flushPromises();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(form.state.isValid).toBe(false);
    });

    it("does NOT block a custom measure save when the aggregation column is set", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      seedMeasureAggregation(form, "field2");
      wrapper.vm.isAggregationEnabled = true;

      await form.handleSubmit();
      await flushPromises();

      const errors = form.getFieldMeta("query_condition.aggregation.having.column")?.errors ?? [];
      expect(errors).toHaveLength(0);
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });
  });

  // ── Cron save gates (R4 RESTORE) ──────────────────────────────────────────
  // Pre-migration AlertSettings.validate() ran validateFrequency() first and
  // returned {valid:false, message:cronJobError}; the orchestrator blocked the
  // save, toasted `if (message)`, and switched to the condition tab. After the
  // migration QueryConfig still RENDERED cronError but nothing gated save — a
  // 1-second cron saved happily. Re-homed into runImperativeQueryChecks.
  describe("cron save gates (runImperativeQueryChecks)", () => {
    const seedCron = (form: any, cron: string, timezone = "UTC") => {
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "custom");
      form.setFieldValue("trigger_condition", {
        period: 10,
        operator: ">=",
        frequency: 10,
        cron,
        threshold: 3,
        silence: 10,
        frequency_type: "cron",
        timezone,
      });
    };

    /** Set the org floor (SECONDS) on the shared test store, restoring after. */
    const withMinInterval = (secs: number | undefined) => {
      const prev = store.state.zoConfig;
      store.state.zoConfig = { ...prev, min_auto_refresh_interval: secs };
      return () => {
        store.state.zoConfig = prev;
      };
    };

    it("blocks a cron save when the interval is below the org minimum", async () => {
      const restore = withMinInterval(300); // 5 minutes
      try {
        wrapper = mountAlert();
        await flushPromises();
        const form = wrapper.vm.form;
        // Every minute = 60s < 300s.
        seedCron(form, "0 * * * * *");

        await form.handleSubmit();
        await flushPromises();

        expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
        // Verbatim pre-migration message (minInterval - 1).
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({
            message: "Frequency should be greater than 299 seconds.",
          }),
        );
        expect(wrapper.vm.activeTab).toBe("condition");
      } finally {
        restore();
      }
    });

    it("blocks a cron save when the expression is invalid", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedCron(form, "not-a-cron");

      await form.handleSubmit();
      await flushPromises();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Invalid cron expression" }),
      );
      expect(wrapper.vm.activeTab).toBe("condition");
    });

    it("blocks a cron save when the timezone is missing (inline-only, NO toast)", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedCron(form, "0 */10 * * * *", "");

      await form.handleSubmit();
      await flushPromises();

      // Pre-migration returned {valid:false, message:null} here and the
      // orchestrator only toasted `if (message)` — so this case blocks + moves
      // to the condition tab WITHOUT a toast (QueryConfig renders the inline
      // "Cron expression and timezone are required").
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(wrapper.vm.activeTab).toBe("condition");
    });

    it("blocks a cron save when the expression is missing", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedCron(form, "");

      await form.handleSubmit();
      await flushPromises();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
    });

    it("ALLOWS a cron save when the interval clears the org minimum", async () => {
      const restore = withMinInterval(300);
      try {
        wrapper = mountAlert();
        await flushPromises();
        const form = wrapper.vm.form;
        // Every 10 minutes = 600s > 300s.
        seedCron(form, "0 */10 * * * *");

        await form.handleSubmit();
        await flushPromises();

        expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      } finally {
        restore();
      }
    });

    it("does NOT run the cron gate in minutes mode", async () => {
      const restore = withMinInterval(300);
      try {
        wrapper = mountAlert();
        await flushPromises();
        const form = wrapper.vm.form;
        seedValidScheduled(form);
        // A garbage cron is irrelevant while frequency_type is 'minutes'.
        form.setFieldValue("trigger_condition.cron", "not-a-cron");
        // 10 min clears the 5-min floor, so the schema rule passes too.
        form.setFieldValue("_ui.checkEvery", 10);

        await form.handleSubmit();
        await flushPromises();

        expect(toast).not.toHaveBeenCalledWith(
          expect.objectContaining({ message: "Invalid cron expression" }),
        );
        expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      } finally {
        restore();
      }
    });
  });

  // ── Workflows link (enterprise/cloud) ──────────────────────────────────────
  // REGRESSION GUARD. The zod migration made `formData` a READ-ONLY view of the
  // form (form.useStore), so the pre-migration `formData.value.workflows = x`
  // became a silent no-op — the write vanished and the link never reached the
  // payload. Every other setter goes through setF(); updateWorkflows must too.
  // This merged CLEANLY (the two sides never touched the same lines), so nothing
  // but a test can catch it.
  describe("workflows link survives to the payload (read-view write guard)", () => {
    it("updateWorkflows WRITES THROUGH to the form (not to the read-view)", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;

      wrapper.vm.updateWorkflows(["wf-1", "wf-2"]);
      await flushPromises();

      // Read back off the FORM, which is the single source of truth. A write to
      // the read-view would leave this at [].
      expect(form.state.values.workflows).toEqual(["wf-1", "wf-2"]);
    });

    it("ships the linked workflows in the create payload", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);

      wrapper.vm.updateWorkflows(["wf-1"]);
      await flushPromises();

      await form.handleSubmit();
      await flushPromises();

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      const [, payload] = (alertsService.create_by_alert_id as any).mock.calls[0];
      expect(payload.workflows).toEqual(["wf-1"]);
    });

    it("defaults to [] so OSS alerts ship the field empty, never undefined", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);

      await form.handleSubmit();
      await flushPromises();

      const [, payload] = (alertsService.create_by_alert_id as any).mock.calls[0];
      expect(payload.workflows).toEqual([]);
    });
  });

  describe("create save path (payload parity — Rule ④)", () => {
    it("creates an alert with the EXACT payload (keys + types + conditions {version:2})", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);

      await form.handleSubmit();
      await flushPromises();

      expect(form.state.isValid).toBe(true);
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);

      const [orgId, payload, folderId] = (alertsService.create_by_alert_id as any).mock.calls[0];

      expect(orgId).toBe("default");
      expect(folderId).toBeDefined();

      // ── EXACT top-level key set (Rule ④ payload parity) ──────────────────
      // Asserted as a SET, not key-by-key: a subset check cannot catch a NEW
      // form-only key leaking to the backend. The form value set is cloneDeep'd
      // wholesale into the payload, so every key seeded into the form ships
      // unless getAlertPayload drops it (it strips uuid/_ui/_meta/logGroupBy —
      // alertPayload.ts:70-84). This list = defaultAlertValue()'s 20 keys
      // (useAlertForm.ts:107-161); prepareAndSaveAlert only re-stamps keys that
      // already exist (folder_id/createdAt/owner/lastTriggeredAt/lastEditedBy).
      // If this fails, do NOT just add the key — check whether it BELONGS on the
      // wire or needs stripping in getAlertPayload.
      //
      // `workflows` was checked against that rule and BELONGS: the alerts table
      // has a `workflows` column (infra/src/table/entity/alerts.rs:52), it is
      // written on save and read back on load (table/alerts/mod.rs:678/732), so
      // it is a real backend field, not a form-only leak. Enterprise/cloud link
      // alerts to workflows through it; in OSS it ships as [].
      //
      // `notify_on_recovery` / `keep_firing_for` / `recovery_destinations` were
      // checked against the same rule and BELONG: all three are columns on the
      // alerts table (entity/alerts.rs `notify_on_recovery` /
      // `keep_firing_for_seconds` / `recovery_destinations`), all three are on
      // the HTTP model, and all three round-trip — save then GET returns them.
      // They are not form-only state. `warning_destinations` is the same: a
      // column on the alerts table, on the HTTP model, and it round-trips.
      expect(Object.keys(payload).sort()).toEqual(
        [
          "context_attributes",
          "createdAt",
          "creates_incident",
          "description",
          "destinations",
          "enabled",
          "folder_id",
          "is_real_time",
          "lastEditedBy",
          "lastTriggeredAt",
          "name",
          "owner",
          "query_condition",
          "row_template",
          "row_template_type",
          "stream_name",
          "stream_type",
          "template",
          "trigger_condition",
          "updatedAt",
          "workflows",
          "pending_period_sec",
          "notify_on_recovery",
          "recovery_destinations",
          "warning_destinations",
          "keep_firing_for",
          "suppress_repeats",
        ].sort(),
      );

      // is_real_time coerced string → boolean
      expect(payload.is_real_time).toBe(false);
      // numeric trigger fields parseInt'd to numbers
      expect(payload.trigger_condition.threshold).toBe(3);
      expect(typeof payload.trigger_condition.threshold).toBe("number");
      expect(payload.trigger_condition.period).toBe(10);
      expect(payload.trigger_condition.frequency).toBe(10);
      expect(payload.trigger_condition.silence).toBe(10);
      // context_attributes array → object (empty here)
      expect(payload.context_attributes).toEqual({});
      // custom + aggregation disabled → aggregation null
      expect(payload.query_condition.aggregation).toBeNull();
      // sql/custom → promql_condition null
      expect(payload.query_condition.promql_condition).toBeNull();
      // conditions wrapped { version: 2, conditions }
      expect(payload.query_condition.conditions).toHaveProperty("version", 2);
      expect(payload.query_condition.conditions).toHaveProperty("conditions");
      expect(payload.query_condition.conditions.conditions.filterType).toBe("group");
      // owner / lastEditedBy from store.state.userInfo.email (create path)
      expect(payload.owner).toBe(store.state.userInfo.email);
      expect(payload.lastEditedBy).toBe(store.state.userInfo.email);
      expect(payload.createdAt).toBeDefined();
      // uuid stripped
      expect(payload.uuid).toBeUndefined();

      expect(alertsService.update_by_alert_id).not.toHaveBeenCalled();
    });
  });

  describe("update save path", () => {
    it.each([
      ["a new alert", false],
      ["a saved alert", true],
    ])("tells AlertSettings whether it edits %s", async (_case, isUpdated) => {
      const tc = { period: 10, operator: ">=", frequency: 10, threshold: 5, silence: 10 };
      wrapper = mountAlert(
        isUpdated
          ? {
              isUpdated,
              modelValue: {
                name: "existing_alert",
                stream_type: "logs",
                stream_name: "_rundata",
                is_real_time: "false",
                query_condition: { type: "custom", sql: "", promql: "", multi_time_range: [] },
                trigger_condition: { ...tc, cron: "", frequency_type: "minutes", timezone: "UTC" },
                destinations: ["email"],
                enabled: true,
              },
            }
          : {},
      );
      await flushPromises();

      expect(wrapper.findComponent({ name: "AlertSettings" }).props("beingUpdated")).toBe(
        isUpdated,
      );
    });

    it.each([1, 30, 240])(
      "preserves a rule pending duration of %s seconds when editing",
      async (seconds) => {
        wrapper = mountAlert({
          isUpdated: true,
          modelValue: {
            name: "pending_rule",
            stream_type: "metrics",
            stream_name: "up",
            is_real_time: false,
            pending_period_sec: seconds,
            query_condition: {
              type: "promql",
              promql: "up",
              promql_rule_mode: true,
              promql_multi_alert: true,
              promql_condition: null,
              sql: "",
              aggregation: null,
              conditions: null,
              vrl_function: "",
              multi_time_range: [],
            },
            trigger_condition: {
              period: 5,
              operator: ">=",
              frequency: 60,
              threshold: 1,
              silence: 0,
              frequency_type: "minutes",
              timezone: "UTC",
            },
            destinations: ["email"],
            context_attributes: {},
            description: "",
            row_template: "",
            row_template_type: "String",
            enabled: true,
          },
          destinations: [{ name: "email" }],
        });
        await flushPromises();
        expect(wrapper.vm.form.state.values.pending_period_sec).toBeCloseTo(seconds / 60);
        const payload = wrapper.vm.getAlertPayload();
        expect(payload.pending_period_sec).toBe(seconds);
        expect(payload.query_condition.promql_multi_alert).toBe(true);
      },
    );

    it("moves the response-only locked names into _ui, out of every save path", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          name: "locked_alert",
          stream_type: "metrics",
          stream_name: "up",
          is_real_time: false,
          query_condition: {
            type: "promql",
            promql: "up",
            promql_condition: null,
            sql: "",
            aggregation: null,
            conditions: null,
            vrl_function: "",
            multi_time_range: [],
          },
          trigger_condition: {
            period: 5,
            operator: ">=",
            frequency: 60,
            threshold: 1,
            silence: 0,
            frequency_type: "minutes",
            timezone: "UTC",
          },
          destinations: [],
          workflows: ["wf1"],
          oncall_team: "tm_sre",
          locked_target_names: { wf1: "Restart pods", tm_sre: "Platform SRE" },
          context_attributes: {},
          description: "",
          row_template: "",
          row_template_type: "String",
          enabled: true,
        },
        destinations: [],
      });
      await flushPromises();

      const values = wrapper.vm.form.state.values;
      expect(values._ui.lockedTargetNames).toEqual({
        wf1: "Restart pods",
        tm_sre: "Platform SRE",
      });
      expect(values.locked_target_names).toBeUndefined();
      const payload = wrapper.vm.getAlertPayload();
      expect(payload.locked_target_names).toBeUndefined();
      expect(payload._ui).toBeUndefined();
      expect(payload.workflows).toEqual(["wf1"]);
      expect(payload.oncall_team).toBe("tm_sre");
    });

    // RBAC lists only the destinations this user may read. One they cannot read must
    // survive a list refresh (it shows as "Missing"), or saving would silently drop it.
    it("keeps a saved destination that the refreshed destinations list does not include", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          name: "rbac_alert",
          stream_type: "metrics",
          stream_name: "up",
          is_real_time: false,
          query_condition: {
            type: "promql",
            promql: "up",
            promql_condition: null,
            sql: "",
            aggregation: null,
            conditions: null,
            vrl_function: "",
            multi_time_range: [],
          },
          trigger_condition: {
            period: 5,
            operator: ">=",
            frequency: 60,
            threshold: 1,
            silence: 0,
            frequency_type: "minutes",
            timezone: "UTC",
          },
          destinations: ["dest-a"],
          context_attributes: {},
          description: "",
          row_template: "",
          row_template_type: "String",
          enabled: true,
        },
        destinations: [],
      });
      await flushPromises();

      await wrapper.setProps({ destinations: [{ name: "dest-c" }] });
      await flushPromises();

      expect(wrapper.vm.form.state.values.destinations).toEqual(["dest-a"]);
      expect(wrapper.vm.getAlertPayload().destinations).toEqual(["dest-a"]);
    });

    it("updates an existing alert via update_by_alert_id (beingUpdated)", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          name: "existing_alert",
          stream_type: "logs",
          stream_name: "_rundata",
          is_real_time: "false",
          query_condition: {
            type: "custom",
            conditions: {
              filterType: "group",
              logicalOperator: "AND",
              groupId: "g1",
              conditions: [],
            },
            sql: "",
            promql: "",
            aggregation: null,
            promql_condition: null,
            vrl_function: null,
            multi_time_range: [],
          },
          trigger_condition: {
            period: 10,
            operator: ">=",
            frequency: 10,
            cron: "",
            threshold: 5,
            silence: 10,
            frequency_type: "minutes",
            timezone: "UTC",
          },
          destinations: ["email"],
          context_attributes: {},
          enabled: true,
          description: "",
          row_template: "",
          row_template_type: "String",
        },
        destinations: [{ name: "email" }],
      });
      await flushPromises();
      const form = wrapper.vm.form;

      expect(wrapper.vm.beingUpdated).toBe(true);
      // edit-prefill seeded the form via form.reset
      expect(form.state.values.name).toBe("existing_alert");
      expect(form.state.values.destinations).toEqual(["email"]);

      await form.handleSubmit();
      await flushPromises();

      expect(form.state.isValid).toBe(true);
      expect(alertsService.update_by_alert_id).toHaveBeenCalledTimes(1);
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();

      const payload = (alertsService.update_by_alert_id as any).mock.calls[0][1];
      expect(payload.is_real_time).toBe(false);
      expect(payload.trigger_condition.threshold).toBe(5);
      expect(payload.query_condition.conditions).toHaveProperty("version", 2);
      // update path stamps lastEditedBy + updatedAt
      expect(payload.lastEditedBy).toBe(store.state.userInfo.email);
      expect(payload.updatedAt).toBeDefined();
    });

    // An edit link without ?folder= (the test router has none) must not save into "default".
    it("saves an edit to the folder the loaded alert names, keeping its stored fields", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          name: "filed_alert",
          folder_id: "f-pay",
          folder_name: "Payments",
          stream_type: "logs",
          stream_name: "_rundata",
          is_real_time: "false",
          pending_period_sec: 90,
          query_condition: {
            type: "custom",
            conditions: {
              filterType: "group",
              logicalOperator: "AND",
              groupId: "g1",
              conditions: [],
            },
            sql: "",
            promql: "",
            aggregation: null,
            promql_condition: null,
            vrl_function: null,
            multi_time_range: [],
          },
          trigger_condition: {
            period: 10,
            operator: ">=",
            frequency: 10,
            cron: "",
            threshold: 5,
            silence: 10,
            frequency_type: "minutes",
            timezone: "UTC",
            notify_on_warning: false,
          },
          destinations: ["email"],
          context_attributes: { team: "" },
          enabled: true,
          description: "",
          row_template: "",
          row_template_type: "String",
        },
        destinations: [{ name: "email" }],
      });
      await flushPromises();
      expect(wrapper.vm.form.state.values.pending_period_sec).toBe(1.5);

      await wrapper.vm.form.handleSubmit();
      await flushPromises();

      const [, payload, folder] = (alertsService.update_by_alert_id as any).mock.calls[0];
      expect(folder).toBe("f-pay");
      expect(payload.folder_id).toBe("f-pay");
      expect(payload).not.toHaveProperty("folder_name");
      expect(payload.pending_period_sec).toBe(90);
      expect(payload.trigger_condition.notify_on_warning).toBe(false);
      expect(payload.context_attributes).toEqual({ team: "" });
    });

    // The JSON editor sends its object as is, so it must hold seconds, the wire unit.
    it("round-trips a 90-second pending period through a JSON edit", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          name: "filed_alert",
          folder_id: "f-pay",
          stream_type: "logs",
          stream_name: "_rundata",
          is_real_time: "false",
          pending_period_sec: 90,
          query_condition: {
            type: "sql",
            conditions: [],
            sql: 'SELECT count(*) AS n FROM "_rundata"',
            promql: "",
            aggregation: null,
            promql_condition: null,
            vrl_function: null,
            multi_time_range: [],
          },
          trigger_condition: {
            period: 10,
            operator: ">=",
            frequency: 10,
            cron: "",
            threshold: 5,
            silence: 10,
            frequency_type: "minutes",
            timezone: "UTC",
          },
          destinations: ["email"],
          context_attributes: {},
          enabled: true,
          description: "",
          row_template: "",
          row_template_type: "String",
        },
        destinations: [{ name: "email" }],
      });
      await flushPromises();
      expect(wrapper.vm.jsonEditorData.pending_period_sec).toBe(90);
      wrapper.vm.streams.logs = [{ name: "_rundata" }];

      await wrapper.vm.saveAlertJson(
        JSON.stringify({ ...wrapper.vm.jsonEditorData, description: "edited in JSON" }),
      );
      await flushPromises();

      expect(wrapper.vm.validationErrors).toEqual([]);
      const [, payload, folder] = (alertsService.update_by_alert_id as any).mock.calls.at(-1);
      expect(payload.pending_period_sec).toBe(90);
      expect(payload.description).toBe("edited in JSON");
      expect(folder).toBe("f-pay");
      expect(payload.folder_id).toBe("f-pay");
      // The form is seeded back in minutes, so a later form Save still sends 90.
      expect(wrapper.vm.form.state.values.pending_period_sec).toBe(1.5);
    });
  });

  // Two tabs on one alert: the second save must not silently undo the first.
  describe("edit conflicts", () => {
    const stored = (overrides: Record<string, any> = {}) => ({
      id: "alert-1",
      version: 1765000000000001,
      name: "existing_alert",
      stream_type: "logs",
      stream_name: "_rundata",
      is_real_time: "false",
      query_condition: {
        type: "custom",
        conditions: { filterType: "group", logicalOperator: "AND", groupId: "g1", conditions: [] },
        sql: "",
        promql: "",
        aggregation: null,
        promql_condition: null,
        vrl_function: null,
        multi_time_range: [],
      },
      trigger_condition: {
        period: 10,
        operator: ">=",
        frequency: 10,
        cron: "",
        threshold: 5,
        silence: 17,
        frequency_type: "minutes",
        timezone: "UTC",
      },
      destinations: ["email"],
      context_attributes: {},
      enabled: true,
      description: "",
      row_template: "",
      row_template_type: "String",
      ...overrides,
    });
    const conflict = {
      response: {
        status: 409,
        data: {
          code: 409,
          message: "This alert was changed since you opened it.",
          error_detail: "alert_edit_conflict",
        },
      },
    };

    it("sends the version it opened as If-Match and keeps it out of the form and payload", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: stored(),
        destinations: [{ name: "email" }],
      });
      await flushPromises();

      expect(wrapper.vm.form.state.values.version).toBeUndefined();
      expect(wrapper.vm.jsonEditorData.version).toBeUndefined();
      await wrapper.vm.form.handleSubmit();
      await flushPromises();

      const [, payload, , version] = (alertsService.update_by_alert_id as any).mock.calls[0];
      expect(version).toBe('"1765000000000001"');
      expect(payload.version).toBeUndefined();
    });

    it("takes the version a save wrote, so a second save from this tab does not conflict", async () => {
      (alertsService.update_by_alert_id as any).mockResolvedValueOnce({
        data: { code: 200 },
        headers: { etag: '"1765000000000002"' },
      });
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: stored(),
        destinations: [{ name: "email" }],
      });
      await flushPromises();

      await wrapper.vm.form.handleSubmit();
      await flushPromises();

      expect(wrapper.vm.editVersion).toBe('"1765000000000002"');
    });

    it("on a conflict offers a reload that reopens the editor from the stored alert", async () => {
      (alertsService.update_by_alert_id as any).mockRejectedValueOnce(conflict);
      const reload = vi.fn();
      const location = window.location;
      Object.defineProperty(window, "location", {
        configurable: true,
        value: { ...location, reload },
      });
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: stored(),
        destinations: [{ name: "email" }],
      });
      await flushPromises();
      const discard = vi.spyOn(wrapper.vm.alertDraft, "discard");
      wrapper.vm.form.setFieldValue("trigger_condition.threshold", 999);

      await wrapper.vm.form.handleSubmit();
      await flushPromises();

      const shown = (toast as any).mock.calls.find(
        ([options]: any[]) => options.message === i18n.global.t("alerts.messages.editConflict"),
      )?.[0];
      expect(shown).toEqual(expect.objectContaining({ variant: "error", timeout: 0 }));
      expect(wrapper.vm.editVersion).toBe('"1765000000000001"');
      expect(reload).not.toHaveBeenCalled();

      shown.action.handler();

      expect(discard).toHaveBeenCalled();
      expect(reload).toHaveBeenCalledTimes(1);
      Object.defineProperty(window, "location", { configurable: true, value: location });
    });

    it("keeps the plain error toast for a conflict that is not an edit conflict", async () => {
      (alertsService.update_by_alert_id as any).mockRejectedValueOnce({
        response: { status: 409, data: { code: 409, message: "Alert is the source of SLOs" } },
      });
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: stored(),
        destinations: [{ name: "email" }],
      });
      await flushPromises();

      await wrapper.vm.form.handleSubmit();
      await flushPromises();

      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "error", message: "Alert is the source of SLOs" }),
      );
      expect(toast).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: i18n.global.t("alerts.messages.editConflict") }),
      );
    });
  });

  // The right rail's Preview card holds the DATA preview for every non-composite
  // alert type; anomaly used to put its generated SQL there instead.
  describe("right-rail Preview card", () => {
    it("renders the anomaly data preview for an anomaly alert", async () => {
      wrapper = mountAlert();
      await flushPromises();

      wrapper.vm.form.setFieldValue("is_real_time", "anomaly");
      await flushPromises();

      expect(wrapper.findComponent({ name: "AnomalyDataPreview" }).exists()).toBe(true);
      expect(wrapper.findComponent({ name: "PreviewAlert" }).exists()).toBe(false);
    });

    it("hands the generated SQL to the detection-config step, not the rail", async () => {
      wrapper = mountAlert();
      await flushPromises();

      wrapper.vm.form.setFieldValue("is_real_time", "anomaly");
      wrapper.vm.form.setFieldValue("stream_name", "_rundata");
      await flushPromises();

      const step = wrapper.findComponent({ name: "AnomalyDetectionConfigStub" });
      expect(step.props("previewSql")).toContain("time_bucket");
    });

    it("shows a failed preview query instead of a verdict", async () => {
      const PreviewStub = defineComponent({
        name: "PreviewAlert",
        setup(_props, { expose }) {
          expose({
            evaluationStatus: ref({ wouldTrigger: true, reason: "12 rows match" }),
            queryFailed: ref(true),
            refreshData: () => {},
          });
          return () => h("div");
        },
      });
      wrapper = mountAlert(
        {},
        {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: { ...stubs, PreviewAlert: PreviewStub },
          },
        },
      );
      await flushPromises();
      wrapper.vm.form.setFieldValue("stream_name", "_rundata");
      await flushPromises();

      expect(wrapper.find('[data-test="add-alert-preview-query-failed"]').text()).toBe(
        i18n.global.t("alerts.previewQueryFailed"),
      );
      expect(wrapper.text()).not.toContain(i18n.global.t("alerts.wouldTrigger"));
    });

    // Stacked below lg, the preview must sit next to the threshold it judges, not under Settings.
    describe("below lg", () => {
      const previewIn = (selector: string) =>
        document.querySelector(selector)?.querySelector('[data-test="add-alert-preview-card"]');
      const mountStacked = async () => {
        wrapper = mountAlert({}, { attachTo: document.body });
        await flushPromises();
        wrapper.vm.form.setFieldValue("stream_name", "_rundata");
        await flushPromises();
      };

      it("puts the preview right after the conditions, before the settings", async () => {
        testLgUp.value = false;
        onTestFinished(() => (testLgUp.value = true));
        await mountStacked();

        const pane = document.querySelector('[data-tab-pane="condition"]')!;
        const preview = previewIn('[data-tab-pane="condition"]')!;
        expect(preview).toBeTruthy();
        const follows = (a: Element, b: Element) =>
          !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
        expect(follows(pane.querySelector("query-config-stub")!, preview)).toBe(true);
        expect(follows(preview, pane.querySelector("alert-settings-stub")!)).toBe(true);
      });

      it("moves it back beside the form at lg and up", async () => {
        testLgUp.value = false;
        onTestFinished(() => (testLgUp.value = true));
        await mountStacked();

        testLgUp.value = true;
        await flushPromises();
        expect(previewIn('[data-tab-pane="condition"]')).toBeFalsy();
        expect(document.querySelector('[data-test="add-alert-preview-card"]')).toBeTruthy();
      });
    });

    it("renders the scheduled data preview for a scheduled alert", async () => {
      wrapper = mountAlert();
      await flushPromises();

      wrapper.vm.form.setFieldValue("is_real_time", "false");
      wrapper.vm.form.setFieldValue("stream_name", "_rundata");
      await flushPromises();

      expect(wrapper.findComponent({ name: "PreviewAlert" }).exists()).toBe(true);
      expect(wrapper.findComponent({ name: "AnomalyDataPreview" }).exists()).toBe(false);
    });
  });

  describe("anomaly save path", () => {
    it("saves via anomalyDetectionService.create with the anomaly_config payload", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;

      // Switch to anomaly mode first; the is_real_time watcher re-seeds
      // anomalyConfig from formData, so set the anomaly fields AFTER it settles.
      form.setFieldValue("is_real_time", "anomaly");
      await flushPromises();
      // name/stream_type/stream_name are FORM fields in anomaly mode too (the
      // topbar binds all three), and useAlertForm's watcher copies them into
      // anomalyConfig for the payload. Drive them through the form like the real
      // UI does — writing anomalyConfig directly is the pre-migration dual-source
      // path, and that watcher fires on any of the three and rewrites all three,
      // so a direct write gets clobbered by the next form edit anyway.
      form.setFieldValue("name", "anom_alert");
      form.setFieldValue("stream_type", "logs");
      form.setFieldValue("stream_name", "_rundata");
      await flushPromises();
      wrapper.vm.anomalyConfig.alert_enabled = false; // no destination requirement
      wrapper.vm.anomalyConfig.query_mode = "filters";

      await wrapper.vm.handleSave();
      await flushPromises();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(anomalyDetectionService.create).toHaveBeenCalledTimes(1);

      const [orgId, payload] = (anomalyDetectionService.create as any).mock.calls[0];
      expect(orgId).toBe("default");
      expect(payload.alert_type).toBe("anomaly_detection");
      expect(payload.name).toBe("anom_alert");
      expect(payload.stream_name).toBe("_rundata");
      expect(payload.anomaly_config).toBeTruthy();
      expect(payload.anomaly_config.query_mode).toBe("filters");
      // Percentile mode: threshold on the wire, and the budget sent as an explicit
      // null rather than omitted. The update endpoint's `alert_budget_per_day` is a
      // double-Option, so an absent key means "leave as-is" and a stored budget
      // could never clear; create reads the same null as None, so one payload
      // shape serves both.
      expect(payload.anomaly_config.threshold).toBe(97);
      expect(payload.anomaly_config.alert_budget_per_day).toBeNull();
    });

    // B5: with notifications off the picker is hidden, so the stored override is cleared.
    it("sends a null template when notifications are off", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      form.setFieldValue("is_real_time", "anomaly");
      await flushPromises();
      form.setFieldValue("name", "anom_alert");
      form.setFieldValue("stream_type", "logs");
      form.setFieldValue("stream_name", "_rundata");
      await flushPromises();
      wrapper.vm.anomalyConfig.alert_enabled = false;
      wrapper.vm.anomalyConfig.query_mode = "filters";
      wrapper.vm.anomalyConfig.template = "ops-card";

      await wrapper.vm.handleSave();
      await flushPromises();

      const [, payload] = (anomalyDetectionService.create as any).mock.calls[0];
      expect(payload.anomaly_config.template).toBeNull();
    });

    it.each([3.25, 4.234, "", "invalid", "Infinity", 0.5, 10.5])(
      "validates a real sensitivity draft %j before saving its payload",
      async (draft) => {
        wrapper = mountAlert(
          {},
          {
            global: {
              provide: { store },
              plugins: [i18n, router],
              stubs: { ...stubs, AnomalyDetectionConfig: false, QueryEditor: true },
            },
          },
        );
        await flushPromises();
        const form = wrapper.vm.form;
        form.setFieldValue("is_real_time", "anomaly");
        await flushPromises();
        form.setFieldValue("name", "anom_alert");
        form.setFieldValue("stream_type", "logs");
        form.setFieldValue("stream_name", "_rundata");
        await flushPromises();
        wrapper.vm.anomalyConfig.alert_enabled = false;
        await wrapper.find('[data-test="anomaly-sensitivity-tier-4"]').trigger("click");
        await wrapper.find('[data-test="anomaly-sensitivity-level"] input').setValue(String(draft));
        await flushPromises();

        await wrapper.vm.handleSave();
        await flushPromises();

        if (typeof draft === "number" && draft >= 1 && draft <= 10) {
          expect(anomalyDetectionService.create).toHaveBeenCalledTimes(1);
          const [, payload] = (anomalyDetectionService.create as any).mock.calls[0];
          expect(payload.anomaly_config.band_width).toBe(draft);
          expect(typeof payload.anomaly_config.band_width).toBe("number");
        } else {
          expect(anomalyDetectionService.create).not.toHaveBeenCalled();
          expect(wrapper.find('[data-test="anomaly-sensitivity-error"]').text()).toBe(
            "Enter a band width from 1 to 10.",
          );
        }
      },
    );

    it("budget mode sends alert_budget_per_day and omits threshold — the API rejects both", async () => {
      // While a budget is set, `threshold` is controller-derived state; a
      // payload carrying both is rejected server-side.
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;

      form.setFieldValue("is_real_time", "anomaly");
      await flushPromises();
      form.setFieldValue("name", "anom_alert");
      form.setFieldValue("stream_type", "logs");
      form.setFieldValue("stream_name", "_rundata");
      await flushPromises();
      wrapper.vm.anomalyConfig.alert_enabled = false;
      wrapper.vm.anomalyConfig.query_mode = "filters";
      wrapper.vm.anomalyConfig.alert_budget_per_day = 2;

      await wrapper.vm.handleSave();
      await flushPromises();

      const [, payload] = (anomalyDetectionService.create as any).mock.calls[0];
      expect(payload.anomaly_config.alert_budget_per_day).toBe(2);
      expect(payload.anomaly_config).not.toHaveProperty("threshold");
    });

    it("blocks anomaly save when the anomaly name is empty", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;

      form.setFieldValue("is_real_time", "anomaly");
      form.setFieldValue("name", "");
      await flushPromises();

      await wrapper.vm.handleSave();
      await flushPromises();

      expect(anomalyDetectionService.create).not.toHaveBeenCalled();
    });

    // The blank name used to be an imperative toast inside saveAnomalyDetection,
    // which cannot paint a field — so the topbar stayed unhighlighted while the
    // toast said to fix the highlighted fields. The rule now lives in the schema
    // and routes to the topbar `name` field.
    it("surfaces the empty anomaly name on the name FIELD, not just a toast", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;

      form.setFieldValue("is_real_time", "anomaly");
      form.setFieldValue("name", "");
      await flushPromises();

      await wrapper.vm.handleSave();
      await flushPromises();

      expect(form.state.isValid).toBe(false);
      expect(
        form.state.fieldMeta.name.errors.map((e: any) => (typeof e === "string" ? e : e?.message)),
      ).toContain("Anomaly name is required.");
      expect(anomalyDetectionService.create).not.toHaveBeenCalled();
    });
  });

  // ── Cross-tab error focus ──────────────────────────────────────────────────
  // Regression: leave a required field blank on the Alert Rules tab, switch to
  // Advanced, hit Save → "Please fix the highlighted fields" fired while the
  // highlighted field sat on a v-show'd-off tab the user could not see, and
  // nothing steered them back. focusOnFirstError skips messages with a null
  // offsetParent (correct on its own — focusing a display:none control no-ops),
  // so every message on the inactive pane was filtered out and it focused
  // nothing. It must bring the tab OWNING the error forward first.
  describe("focusOnFirstError (cross-tab)", () => {
    let offsetParent: any;

    beforeEach(() => {
      // jsdom has no layout, so offsetParent is null for EVERYTHING — which would
      // make an already-visible message look hidden and mask which branch runs.
      // Model just the rule this code leans on: display:none has no offsetParent.
      offsetParent = vi
        .spyOn(HTMLElement.prototype, "offsetParent", "get")
        .mockImplementation(function (this: HTMLElement) {
          let node: HTMLElement | null = this;
          while (node) {
            if (node.style?.display === "none") return null;
            node = node.parentElement;
          }
          return document.body;
        });
      // Not implemented in jsdom.
      (Element.prototype as any).scrollIntoView = vi.fn();
    });

    afterEach(() => offsetParent?.mockRestore());

    /** Stand in for the error an OForm* field renders once the schema fails —
     *  the step children are stubbed here, so inject the same shape they emit
     *  (a [role="alert"] message beside its control) into the real pane. */
    const seedFieldError = (tab: string): HTMLInputElement => {
      const pane = wrapper.find(`[data-tab-pane="${tab}"]`).element;
      const field = document.createElement("div");
      field.innerHTML = '<span role="alert">At least one destination is required.</span><input />';
      pane.appendChild(field);
      return field.querySelector("input") as HTMLInputElement;
    };

    it("brings the tab owning the error forward and focuses the field", async () => {
      // Attached: focusOnFirstError reaches for the live document (the real
      // <form> + focus()), which a detached wrapper has no place in.
      wrapper = mountAlert({}, { attachTo: document.body });
      await flushPromises();
      const input = seedFieldError("condition");
      wrapper.vm.activeTab = "advanced";
      await nextTick();

      wrapper.vm.focusOnFirstError();
      await flushPromises();

      expect(wrapper.vm.activeTab).toBe("condition");
      expect(document.activeElement).toBe(input);
    });

    it("stays put when the error is already on the visible tab", async () => {
      wrapper = mountAlert({}, { attachTo: document.body });
      await flushPromises();
      const input = seedFieldError("condition");
      wrapper.vm.activeTab = "condition";
      await nextTick();

      wrapper.vm.focusOnFirstError();
      await flushPromises();

      expect(wrapper.vm.activeTab).toBe("condition");
      expect(document.activeElement).toBe(input);
    });

    // Anomaly mode swaps the tab headers wholesale, but every pane stays in the
    // DOM (v-show). Hopping onto a pane with no header would strand the user on
    // a tab the toggle group cannot show or leave.
    it("never hops to a tab that has no header in the current mode", async () => {
      wrapper = mountAlert({}, { attachTo: document.body });
      await flushPromises();
      wrapper.vm.form.setFieldValue("is_real_time", "anomaly");
      await flushPromises();
      expect(wrapper.vm.activeTab).toBe("anomaly-config");

      seedFieldError("condition"); // stale message on the now-headerless pane
      wrapper.vm.focusOnFirstError();
      await flushPromises();

      expect(wrapper.vm.activeTab).toBe("anomaly-config");
    });
  });

  describe("summary values and the fields they name", () => {
    const zoConfig = store.state.zoConfig;
    const isEnterprise = config.isEnterprise;

    beforeEach(() => {
      config.isEnterprise = "true";
      store.state.zoConfig = { ...zoConfig, incidents_enabled: true };
      // Not implemented in jsdom.
      (Element.prototype as any).scrollIntoView = vi.fn();
    });
    afterEach(() => {
      config.isEnterprise = isEnterprise;
      store.state.zoConfig = zoConfig;
    });

    it("takes the incident title value in the summary to its input", async () => {
      wrapper = mountAlert(
        {},
        {
          attachTo: document.body,
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: { ...stubs, AlertSettings: false, AlertSummary: false },
          },
        },
      );
      await flushPromises();
      seedValidScheduled(wrapper.vm.form);
      wrapper.vm.form.setFieldValue("creates_incident", true);
      wrapper.vm.form.setFieldValue("incident_title_template", "Errors on {stream_name}");
      await flushPromises();
      expect(wrapper.find('[data-focus-target="incident_title_template"]').text()).toBe(
        "Errors on {stream_name}",
      );
      const input = wrapper.get('[data-test="alert-incident-title-template-input-field"]');
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());

      wrapper.vm.focusManager.focusField("incident_title_template", "auto");

      expect(warn).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(document.activeElement).toBe(input.element));
    });
  });

  // ── Pure util regression (independent of the form) ─────────────────────────
  describe("generateWhereClause (V2 conditions)", () => {
    const streamFieldsMap = {
      age: { label: "age", value: "age", type: "Int64" },
      city: { label: "city", value: "city", type: "String" },
    };

    it("builds a simple numeric where clause without quotes", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          {
            filterType: "condition",
            column: "age",
            operator: ">",
            value: 30,
            logicalOperator: "AND",
          },
        ],
      };
      expect(generateWhereClause(group, streamFieldsMap)).toBe("WHERE age > 30");
    });

    it("quotes string values", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          {
            filterType: "condition",
            column: "city",
            operator: "=",
            value: "delhi",
            logicalOperator: "AND",
          },
        ],
      };
      expect(generateWhereClause(group, streamFieldsMap)).toBe("WHERE city = 'delhi'");
    });

    it("returns empty string for an invalid group", () => {
      expect(generateWhereClause(null as any, streamFieldsMap)).toBe("");
    });
  });

  describe("composite alert integration", () => {
    const compositeCondition = {
      expression: "{id-a} && {id-b}",
      warning_counts_as_firing: true,
      stale_child_policy: "use_last_state",
    };

    it("offers Composite and replaces query controls when the capability is available", async () => {
      const previous = store.state.zoConfig.composite_alerts_available;
      try {
        store.state.zoConfig.composite_alerts_available = true;
        wrapper = mountAlert();
        await flushPromises();

        expect(wrapper.vm.alertTypeOptions).toEqual(
          expect.arrayContaining([expect.objectContaining({ value: "composite" })]),
        );
        wrapper.vm.form.setFieldValue("is_real_time", "composite");
        await flushPromises();

        expect(wrapper.findComponent({ name: "CompositeAlertForm" }).exists()).toBe(true);
        expect(wrapper.findComponent({ name: "QueryConfig" }).exists()).toBe(false);
      } finally {
        store.state.zoConfig.composite_alerts_available = previous;
      }
    });

    it("says on the disabled Save what a composite still needs", async () => {
      wrapper = mountAlert({ destinations: [] });
      await flushPromises();
      const form = wrapper.vm.form;
      form.setFieldValue("is_real_time", "composite");
      await flushPromises();
      const save = () => wrapper.find('[data-test="add-alert-submit-btn"]');
      const reason = () => wrapper.find(`#${save().attributes("aria-describedby")}`).text();

      expect(save().attributes("aria-disabled")).toBe("true");
      expect(reason()).toBe(i18n.global.t("alerts.composite.saveNeedsSubAlerts"));

      form.setFieldValue("children", [
        { alert_id: "id-a", name: "A", accessible: true },
        { alert_id: "id-b", name: "B", accessible: true },
      ]);
      form.setFieldValue("composite_condition", { ...compositeCondition, expression: "{id-a}" });
      await flushPromises();
      expect(reason()).toBe(i18n.global.t("alerts.composite.invalidExpression"));
    });

    it("opens the Save reason when the Save button takes keyboard focus", async () => {
      wrapper = mountAlert({ destinations: [] }, { attachTo: document.body });
      await flushPromises();
      wrapper.vm.form.setFieldValue("is_real_time", "composite");
      await flushPromises();

      wrapper
        .find('[data-test="add-alert-submit-btn"]')
        .element.dispatchEvent(new FocusEvent("focus"));
      await new Promise((resolve) => setTimeout(resolve, 400));
      await flushPromises();

      expect(document.querySelector('[data-test="o-tooltip-content"]')?.textContent).toContain(
        i18n.global.t("alerts.composite.saveNeedsSubAlerts"),
      );
    });

    it("gives no reason on Save while the server has yet to check a saved composite", async () => {
      vi.mocked(alertsService.validateComposite).mockReturnValueOnce(new Promise(() => {}) as any);
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          id: "composite-1",
          alert_type: "composite",
          is_real_time: "composite",
          name: "checkout_degraded",
          enabled: true,
          destinations: ["pager"],
          trigger_condition: { silence: 15 },
          composite_condition: compositeCondition,
          children: [
            { alert_id: "id-a", name: "Errors", accessible: true },
            { alert_id: "id-b", name: "Latency", accessible: true },
          ],
        },
      });
      await flushPromises();
      const save = wrapper.find('[data-test="add-alert-submit-btn"]');

      expect(save.attributes("aria-describedby")).toBeUndefined();
      expect(save.text()).not.toContain(i18n.global.t("alerts.composite.invalidExpression"));
    });

    it("saves an ID-only composite payload without stream, query, threshold, or cadence fields", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      form.setFieldValue("is_real_time", "composite");
      form.setFieldValue("name", "checkout_degraded");
      form.setFieldValue("stream_type", "");
      form.setFieldValue("stream_name", "");
      form.setFieldValue("destinations", ["pager"]);
      form.setFieldValue("trigger_condition", { silence: 15 });
      form.setFieldValue("composite_condition", compositeCondition);
      form.setFieldValue("children", [
        { alert_id: "id-a", name: "Renamed error alert", accessible: true },
        { alert_id: "id-b", name: "Moved latency alert", accessible: true },
      ]);

      await form.handleSubmit();
      await flushPromises();

      const payload = vi.mocked(alertsService.create_by_alert_id).mock.calls.at(-1)?.[1];
      expect(payload).toEqual(
        expect.objectContaining({
          alert_type: "composite",
          name: "checkout_degraded",
          trigger_condition: { silence: 15 },
          composite_condition: compositeCondition,
        }),
      );
      expect(payload).not.toHaveProperty("stream_name");
      expect(payload).not.toHaveProperty("query_condition");
      expect(payload).not.toHaveProperty("period");
      expect(JSON.stringify(payload)).not.toContain("Renamed error alert");
      expect(JSON.stringify(payload)).not.toContain("Moved latency alert");
    });

    it("edit round-trip keeps expression IDs when child names and folders have changed", async () => {
      const modelValue = {
        id: "composite-1",
        alert_type: "composite",
        is_real_time: "composite",
        name: "checkout_degraded",
        enabled: true,
        destinations: ["pager"],
        trigger_condition: { silence: 15 },
        composite_condition: compositeCondition,
        children: [
          {
            alert_id: "id-a",
            name: "New child name",
            folder_id: "moved-folder",
            accessible: true,
          },
          { alert_id: "id-b", name: "High latency", folder_id: "default", accessible: true },
        ],
      };
      const warning =
        "This alert's workflow will not run: Workflows is not included in your license.";
      (alertsService.update_by_alert_id as any).mockResolvedValueOnce({
        data: { code: 200, message: "Alert Updated", warnings: [warning] },
      });
      wrapper = mountAlert({ modelValue, isUpdated: true });
      await flushPromises();

      expect(wrapper.vm.form.state.values.composite_condition.expression).toBe("{id-a} && {id-b}");
      await wrapper.vm.form.handleSubmit();
      await flushPromises();

      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "warning", message: warning }),
      );

      expect(alertsService.update_by_alert_id).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          id: "composite-1",
          composite_condition: compositeCondition,
        }),
        expect.anything(),
        null,
      );
    });

    // The composite GET names its folder `folderId`; an edit link without ?folder= keeps it.
    it("saves a composite edit to its own folder, keeping key-only context attributes", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          id: "composite-2",
          alert_type: "composite",
          is_real_time: "composite",
          name: "checkout_degraded",
          folderId: "f-ops",
          enabled: true,
          destinations: ["pager"],
          trigger_condition: { silence: 15 },
          composite_condition: compositeCondition,
          children: [
            { alert_id: "id-a", name: "Errors", accessible: true },
            { alert_id: "id-b", name: "Latency", accessible: true },
          ],
        },
      });
      await flushPromises();
      wrapper.vm.form.setFieldValue("context_attributes", [
        { key: "team", value: "" },
        { key: "", value: "orphan" },
        { key: "tier", value: "1" },
      ]);

      await wrapper.vm.form.handleSubmit();
      await flushPromises();

      const [, payload, folder] = (alertsService.update_by_alert_id as any).mock.calls.at(-1);
      expect(folder).toBe("f-ops");
      expect(payload.context_attributes).toEqual({ team: "", tier: "1" });
    });
  });

  // ── Query mode at Save ─────────────────────────────────────────────────────
  // Only the selected mode runs. A Builder alert with no conditions matches
  // every row, so SQL kept in the other tab must not save silently as Builder.
  // These drive the real footer Save button and the real Alert Type toggle.
  describe("query mode at Save", () => {
    const SQL = `SELECT level FROM "default" WHERE level='CRITICAL'`;
    const emptyTree = { filterType: "group", logicalOperator: "AND", groupId: "", conditions: [] };

    const seedEmptyBuilder = (form: any, sql: string) => {
      seedValidScheduled(form);
      form.setFieldValue("query_condition.conditions", emptyTree);
      form.setFieldValue("query_condition.sql", sql);
    };

    // Await the handler the footer Save button runs, so each save settles inside
    // its own test. `form.state` read here does not follow the submit (its
    // submissionAttempts stays 0 while the save runs), so polling isSubmitting
    // passed at once and let a slow save leak into the next test.
    const clickSave = async () => {
      expect(wrapper.find('[data-test="add-alert-submit-btn"]').exists()).toBe(true);
      await wrapper.vm.handleSave();
      await flushPromises();
    };

    // Control for the next test: the same form saves once the SQL is gone, so
    // the dialog is the only thing that can hold the save back.
    it("saves an empty Builder alert when no other mode has content", async () => {
      wrapper = mountAlert();
      await flushPromises();
      seedEmptyBuilder(wrapper.vm.form, "");

      await clickSave();

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });

    it("asks which mode to use instead of saving an empty Builder over stored SQL", async () => {
      wrapper = mountAlert();
      await flushPromises();
      seedEmptyBuilder(wrapper.vm.form, SQL);

      // The real footer button. The dialog opens once the schema passes.
      await wrapper.find('[data-test="add-alert-submit-btn"]').trigger("click");
      await vi.waitFor(() => expect(wrapper.vm.saveModeDialogOpen).toBe(true), { timeout: 4000 });
      await flushPromises();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      // ODialog teleports to document.body, outside the wrapper.
      expect(document.querySelector('[data-test="alert-save-mode-dialog"]')).not.toBeNull();
    });

    // Enter in the alert name field calls form.requestSubmit() (OInlineEdit),
    // which goes straight to the form's submit and never through handleSave.
    it("asks which mode to use when the form is submitted with Enter", async () => {
      wrapper = mountAlert();
      await flushPromises();
      seedEmptyBuilder(wrapper.vm.form, SQL);

      await wrapper.find("form").trigger("submit");
      await vi.waitFor(() => expect(wrapper.vm.saveModeDialogOpen).toBe(true), { timeout: 4000 });
      await flushPromises();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(document.querySelector('[data-test="alert-save-mode-dialog"]')).not.toBeNull();
    });

    it("locks the anomaly alert type while anomaly_detection is license-locked", async () => {
      store.state.zoConfig.features = { anomaly_detection: "locked" };
      try {
        wrapper = mountAlert();
        await flushPromises();
        const anomaly = wrapper.vm.alertTypeOptions.find((o: any) => o.value === "anomaly");
        expect(anomaly?.locked).toBe(true);
        const item = wrapper.find('[data-test="add-alert-type-tab-anomaly"]');
        expect(item.attributes("disabled")).toBeDefined();
        wrapper.vm.onAlertTypeChange("anomaly");
        await flushPromises();
        expect(wrapper.vm.form.state.values.is_real_time).not.toBe("anomaly");
      } finally {
        delete store.state.zoConfig.features;
      }
    });

    it("falls back to Builder and keeps the SQL when Alert Type switches to Realtime", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", SQL);
      await flushPromises();

      await wrapper.find('[data-test="add-alert-type-tab-true"]').trigger("click");
      await flushPromises();

      expect(form.state.values.is_real_time).toBe("true");
      expect(form.state.values.query_condition.type).toBe("custom");
      expect(form.state.values.query_condition.sql).toBe(SQL);
    });

    it("stays on Builder with the SQL kept when Alert Type switches back to Scheduled", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", SQL);
      await flushPromises();

      await wrapper.find('[data-test="add-alert-type-tab-true"]').trigger("click");
      await flushPromises();
      await wrapper.find('[data-test="add-alert-type-tab-false"]').trigger("click");
      await flushPromises();

      expect(form.state.values.is_real_time).toBe("false");
      expect(form.state.values.query_condition.type).toBe("custom");
      expect(form.state.values.query_condition.sql).toBe(SQL);
    });

    it("keeps the Compare-with-Past windows through a Realtime round trip", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.multi_time_range", [{ offSet: "1h" }]);
      await flushPromises();

      await wrapper.find('[data-test="add-alert-type-tab-true"]').trigger("click");
      await flushPromises();
      await wrapper.find('[data-test="add-alert-type-tab-false"]').trigger("click");
      await flushPromises();

      expect(form.state.values.query_condition.multi_time_range).toEqual([{ offSet: "1h" }]);
    });

    // The windows stay in the form; the payload is what keeps them off a Realtime alert.
    it("sends no Compare-with-Past windows when a SQL alert is saved as Realtime", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.conditions", builderTree);
      form.setFieldValue("query_condition.multi_time_range", [{ offSet: "1h" }]);
      await flushPromises();

      await wrapper.find('[data-test="add-alert-type-tab-true"]').trigger("click");
      await flushPromises();
      await clickSave();

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      expect(savedPayload().is_real_time).toBe(true);
      expect(savedPayload().query_condition.type).toBe("custom");
      expect(savedPayload().query_condition.multi_time_range).toEqual([]);
    });

    const builderTree = {
      ...emptyTree,
      conditions: [
        {
          filterType: "condition",
          column: "field1",
          operator: "=",
          value: "x",
          logicalOperator: "AND",
        },
      ],
    };

    const dialogEl = (name: string) =>
      document.querySelector<HTMLElement>(`[data-test="alert-save-mode-${name}"]`);

    const dialogButton = (which: "primary" | "secondary") =>
      document.querySelector<HTMLElement>(
        `[data-test="alert-save-mode-dialog"] [data-test="o-dialog-${which}-btn"]`,
      );

    // Primary awaits the handler the dialog's Save runs (see clickSave); Cancel
    // only closes the dialog.
    const clickDialog = async (which: "primary" | "secondary") => {
      expect(dialogButton(which)).not.toBeNull();
      if (which === "primary") await wrapper.vm.saveWithPickedMode();
      else dialogButton(which)!.click();
      await flushPromises();
    };

    const savedPayload = () => (alertsService.create_by_alert_id as any).mock.calls[0][1];

    const noteText = () =>
      dialogEl("dialog")?.querySelector('[data-test="alert-save-mode-note"]')?.textContent?.trim();

    it("saves with SQL mode from the dialog when Builder is empty", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedEmptyBuilder(form, SQL);
      let tabAtSave: unknown;
      (alertsService.create_by_alert_id as any).mockImplementationOnce(() => {
        tabAtSave = form.state.values._meta.tab;
        return Promise.resolve({ data: { code: 200, message: "Alert saved" } });
      });

      await clickSave();
      expect(dialogEl("dialog")?.textContent).toContain("Choose Query Mode");
      expect(dialogEl("lead")?.textContent?.trim()).toBe(
        "Builder is selected but empty. SQL is set up.",
      );
      expect(dialogEl("dialog")?.textContent).not.toContain("-line query");
      // The dialog opens on the mode selected in the form; only a click changes it.
      expect(dialogEl("option-custom")?.getAttribute("data-state")).toBe("on");
      expect(dialogButton("primary")?.textContent).toContain("Save with Builder Mode");
      expect(dialogEl("warning")?.textContent).toContain("No filters, so every row in");
      expect(noteText()).toBe("Only Builder mode runs. SQL mode is not used.");

      dialogEl("option-sql")!.click();
      await flushPromises();
      expect(dialogButton("primary")?.textContent).toContain("Save with SQL Mode");
      // SQL holds a query, so the picked mode needs no warning.
      expect(dialogEl("warning")).toBeNull();
      expect(noteText()).toBe("Only SQL mode runs.");

      // The real dialog button, waiting for the save it starts.
      dialogButton("primary")!.click();
      await vi.waitFor(() => expect(alertsService.create_by_alert_id).toHaveBeenCalled(), {
        timeout: 4000,
      });
      await flushPromises();

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      expect(savedPayload().query_condition.type).toBe("sql");
      expect(tabAtSave).toBe("sql");
      expect(dialogEl("dialog")).toBeNull();
    });

    it("saves as Builder when the dialog is saved without changing the pick", async () => {
      wrapper = mountAlert();
      await flushPromises();
      seedEmptyBuilder(wrapper.vm.form, SQL);

      await clickSave();
      await clickDialog("primary");

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      expect(savedPayload().query_condition.type).toBe("custom");
    });

    it("opens with SQL picked when SQL is selected and Builder also has a condition", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.conditions", builderTree);

      await clickSave();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(dialogEl("dialog")?.textContent).toContain("Builder and SQL are both set up.");
      expect(dialogEl("option-sql")?.getAttribute("data-state")).toBe("on");
    });

    it("saves as Builder when Builder is picked in the dialog", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.conditions", builderTree);

      await clickSave();
      expect(noteText()).toBe("Only SQL mode runs. Builder mode is not used.");
      dialogEl("option-custom")!.click();
      await flushPromises();
      expect(noteText()).toBe("Only Builder mode runs. SQL mode is not used.");
      expect(dialogEl("dialog")?.textContent).not.toContain("filter condition");
      expect(dialogButton("primary")?.textContent).toContain("Save with Builder Mode");

      await clickDialog("primary");

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      expect(savedPayload().query_condition.type).toBe("custom");
    });

    // SQL selected with a query, plus a Builder condition: the dialog asks.
    const seedSqlAndBuilder = (form: any) => {
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.conditions", builderTree);
    };

    it("does not ask again after the user retries a save that failed with their pick", async () => {
      wrapper = mountAlert();
      await flushPromises();
      seedSqlAndBuilder(wrapper.vm.form);
      (alertsService.create_by_alert_id as any).mockRejectedValueOnce(new Error("save failed"));

      await clickSave();
      dialogEl("option-custom")!.click();
      await flushPromises();
      await clickDialog("primary");
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);

      await clickSave();

      expect(dialogEl("dialog")).toBeNull();
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(2);
      expect((alertsService.create_by_alert_id as any).mock.calls[1][1].query_condition.type).toBe(
        "custom",
      );
    });

    // The schema runs first: a form with field errors shows them, not the dialog.
    it("shows the invalid-form toast and no dialog when the form has field errors", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedEmptyBuilder(form, SQL);
      form.setFieldValue("trigger_condition.silence", "");

      await clickSave();

      expect(dialogEl("dialog")).toBeNull();
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: i18n.global.t("alerts.messages.fixHighlightedFields"),
        }),
      );
    });

    // "avg of took >= 500" over every row is a working Builder alert.
    it("counts a Builder aggregation with no filters as content", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedEmptyBuilder(form, SQL);
      form.setFieldValue("query_condition.aggregation", {
        function: "avg",
        group_by: [],
        having: { column: "took", operator: ">=", value: 500 },
      });
      wrapper.vm.isAggregationEnabled = true;

      await clickSave();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(dialogEl("dialog")?.textContent).toContain("Builder and SQL are both set up.");
      expect(dialogEl("option-custom")?.getAttribute("data-state")).toBe("on");
    });

    // The warning and the lead line judge "empty" the same way.
    it("does not warn about filters when the picked Builder has an Alert if aggregation", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedEmptyBuilder(form, SQL);
      form.setFieldValue("query_condition.aggregation", {
        function: "min",
        group_by: [],
        having: { column: "_timestamp", operator: ">=", value: 3 },
      });
      wrapper.vm.isAggregationEnabled = true;

      await clickSave();

      expect(dialogEl("lead")?.textContent?.trim()).toBe("Builder and SQL are both set up.");
      expect(dialogEl("option-custom")?.getAttribute("data-state")).toBe("on");
      expect(dialogEl("warning")).toBeNull();
    });

    it("warns that no query is written when the picked SQL holds only the starter query", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", 'SELECT * FROM "_rundata"');
      form.setFieldValue("query_condition.conditions", builderTree);

      await clickSave();

      expect(dialogEl("lead")?.textContent?.trim()).toBe(
        "SQL is selected but empty. Builder is set up.",
      );
      expect(dialogEl("option-sql")?.getAttribute("data-state")).toBe("on");
      expect(dialogEl("warning")?.textContent?.trim()).toBe("No query written yet");
    });

    // The Compare-with-Past windows are SQL-only; the backend still runs them
    // for a Builder alert, and the UI cannot show them off the SQL tab.
    it("sends no Compare-with-Past windows when Builder is picked in the dialog", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.conditions", builderTree);
      form.setFieldValue("query_condition.multi_time_range", [{ offSet: "1h" }]);

      await clickSave();
      dialogEl("option-custom")!.click();
      await flushPromises();
      await clickDialog("primary");

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      expect(savedPayload().query_condition.type).toBe("custom");
      expect(savedPayload().query_condition.multi_time_range).toEqual([]);
    });

    it("keeps the Compare-with-Past windows in the form when a Builder save fails", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedSqlAndBuilder(form);
      form.setFieldValue("query_condition.multi_time_range", [{ offSet: "1h" }]);
      (alertsService.create_by_alert_id as any).mockRejectedValueOnce(new Error("save failed"));

      await clickSave();
      dialogEl("option-custom")!.click();
      await flushPromises();
      await clickDialog("primary");

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      expect(form.state.values.query_condition.multi_time_range).toEqual([{ offSet: "1h" }]);
    });

    it("lists all three modes when Builder, SQL and PromQL all have content", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("stream_type", "metrics");
      form.setFieldValue("query_condition.type", "promql");
      form.setFieldValue("query_condition.promql", "up");
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.conditions", builderTree);

      await clickSave();

      expect(dialogEl("option-custom")).not.toBeNull();
      expect(dialogEl("option-sql")).not.toBeNull();
      expect(dialogEl("option-promql")).not.toBeNull();
      expect(dialogEl("dialog")?.textContent).toContain("Builder, SQL and PromQL are all set up.");
      expect(noteText()).toBe("Only PromQL mode runs. Builder and SQL modes are not used.");
    });

    // The reported alert, as the GET returns it: Builder with no conditions
    // over the SQL that was meant to run.
    it("asks on Save when a loaded Builder alert has no conditions but stores SQL", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          name: "existing_alert",
          stream_type: "logs",
          stream_name: "default",
          is_real_time: false,
          query_condition: {
            type: "custom",
            conditions: { version: 2, conditions: { ...emptyTree, groupId: "g" } },
            sql: SQL,
          },
          trigger_condition: {
            period: 10,
            operator: ">=",
            frequency: 10,
            cron: "",
            threshold: 5,
            silence: 10,
            frequency_type: "minutes",
            timezone: "UTC",
          },
          destinations: ["email"],
        },
        destinations: [{ name: "email" }],
      });
      await flushPromises();

      await clickSave();

      expect(alertsService.update_by_alert_id).not.toHaveBeenCalled();
      expect(dialogEl("option-custom")?.getAttribute("data-state")).toBe("on");
    });

    // A SQL alert saved through the dialog keeps its Builder filters, so without
    // the stored type as the confirmed mode every later edit would ask again.
    const mountSavedSqlAlert = () =>
      mountAlert({
        isUpdated: true,
        modelValue: {
          name: "existing_sql_alert",
          description: "",
          stream_type: "logs",
          stream_name: "default",
          is_real_time: false,
          query_condition: {
            type: "sql",
            conditions: { version: 2, conditions: { ...builderTree, groupId: "g" } },
            sql: SQL,
          },
          trigger_condition: {
            period: 10,
            operator: ">=",
            frequency: 10,
            cron: "",
            threshold: 5,
            silence: 10,
            frequency_type: "minutes",
            timezone: "UTC",
          },
          destinations: ["email"],
        },
        destinations: [{ name: "email" }],
      });

    it("saves an edit without asking when the stored mode is unchanged", async () => {
      wrapper = mountSavedSqlAlert();
      await flushPromises();

      await clickSave();

      expect(wrapper.vm.saveModeDialogOpen).toBe(false);
      expect(alertsService.update_by_alert_id).toHaveBeenCalledTimes(1);
    });

    it("asks on an edit that switches away from the stored mode", async () => {
      wrapper = mountSavedSqlAlert();
      await flushPromises();
      wrapper.vm.form.setFieldValue("query_condition.type", "custom");

      await clickSave();

      expect(alertsService.update_by_alert_id).not.toHaveBeenCalled();
      expect(dialogEl("option-custom")?.getAttribute("data-state")).toBe("on");
    });

    it("says no query is written when the picked SQL mode is empty", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", "");
      form.setFieldValue("query_condition.conditions", builderTree);

      await clickSave();
      expect(dialogEl("option-sql")?.getAttribute("data-state")).toBe("on");

      expect(dialogEl("dialog")?.textContent).toContain("No query written yet");
    });

    it("warns that every row counts when Builder is picked with no filters", async () => {
      wrapper = mountAlert();
      await flushPromises();
      seedEmptyBuilder(wrapper.vm.form, SQL);

      await clickSave();
      expect(dialogEl("option-custom")?.getAttribute("data-state")).toBe("on");

      expect(dialogEl("dialog")?.textContent).toContain("No filters, so every row in");
    });

    // The dialog content stays mounted through its exit animation, so a quick
    // second click can land on Save after the first save is done. jsdom drops
    // the content at once, so the second click calls the button's handler.
    it("saves once when the dialog Save is clicked twice quickly", async () => {
      wrapper = mountAlert();
      await flushPromises();
      seedEmptyBuilder(wrapper.vm.form, SQL);

      await clickSave();
      await clickDialog("primary");
      await wrapper.vm.saveWithPickedMode();
      await flushPromises();

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      // The saved form is reset, so a second submit would fail with this toast.
      expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    });

    it("saves a SQL alert without asking when only SQL has content", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedEmptyBuilder(form, SQL);
      form.setFieldValue("query_condition.type", "sql");

      await clickSave();

      expect(dialogEl("dialog")).toBeNull();
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });

    it("saves nothing and changes nothing when the dialog is cancelled", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedEmptyBuilder(form, SQL);

      await clickSave();
      await clickDialog("secondary");

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(form.state.values.query_condition.type).toBe("custom");
      expect(dialogEl("dialog")).toBeNull();
    });

    it("does not ask when the SQL tab holds only the starter query", async () => {
      wrapper = mountAlert();
      await flushPromises();
      seedEmptyBuilder(wrapper.vm.form, `SELECT * FROM "_rundata"`);

      await clickSave();

      expect(dialogEl("dialog")).toBeNull();
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });

    it("does not count the default metrics aggregation as Builder content", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedEmptyBuilder(form, "");
      form.setFieldValue("stream_type", "metrics");
      form.setFieldValue("query_condition.aggregation", {
        function: "avg",
        group_by: [],
        having: { column: "value", operator: ">=", value: 1 },
      });
      form.setFieldValue("query_condition.type", "promql");
      form.setFieldValue("query_condition.promql", "up");
      form.setFieldValue("query_condition.promql_condition", { operator: ">=", value: 1 });

      await clickSave();

      expect(dialogEl("dialog")).toBeNull();
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });

    it("does not ask for a Realtime alert that keeps SQL text", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedEmptyBuilder(form, SQL);
      form.setFieldValue("is_real_time", "true");

      await clickSave();

      expect(dialogEl("dialog")).toBeNull();
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });

    // Anomaly and composite alerts have no query mode, so leftover query text never asks.
    it("does not ask for an anomaly alert that keeps SQL and a Builder condition", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      form.setFieldValue("is_real_time", "anomaly");
      await flushPromises();
      form.setFieldValue("name", "anom_alert");
      form.setFieldValue("stream_type", "logs");
      form.setFieldValue("stream_name", "_rundata");
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.conditions", builderTree);
      await flushPromises();
      wrapper.vm.anomalyConfig.alert_enabled = false;
      wrapper.vm.anomalyConfig.query_mode = "filters";

      await wrapper.vm.handleSave();
      await flushPromises();

      expect(wrapper.vm.saveModeDialogOpen).toBe(false);
      expect(anomalyDetectionService.create).toHaveBeenCalledTimes(1);
    });

    it("does not ask for a composite alert that keeps SQL and a Builder condition", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      form.setFieldValue("is_real_time", "composite");
      form.setFieldValue("name", "checkout_degraded");
      form.setFieldValue("stream_type", "");
      form.setFieldValue("stream_name", "");
      form.setFieldValue("destinations", ["pager"]);
      form.setFieldValue("trigger_condition", { silence: 15 });
      form.setFieldValue("composite_condition", {
        expression: "{id-a} && {id-b}",
        warning_counts_as_firing: true,
        stale_child_policy: "use_last_state",
      });
      form.setFieldValue("children", [
        { alert_id: "id-a", name: "Error alert", accessible: true },
        { alert_id: "id-b", name: "Latency alert", accessible: true },
      ]);
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.conditions", builderTree);

      await wrapper.vm.handleSave();
      await flushPromises();

      expect(wrapper.vm.saveModeDialogOpen).toBe(false);
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });
  });

  // The stream-name field follows the FROM table of the SQL query, debounced
  // 600 ms in useAlertForm. The clock is fake from before mount: a debounce
  // timer started on real time would swallow later calls, and the no-change
  // assertion would then pass without the sync ever running.
  describe("SQL → stream-name sync", () => {
    const fromTable = (sql: string) => ({
      ast: { from: [{ table: /FROM "([^"]+)"/i.exec(sql)?.[1] }] },
    });
    // Runs pending promises and any debounced sync (flushPromises would wait
    // on the fake clock).
    const settle = () => vi.advanceTimersByTimeAsync(700);

    beforeEach(() => {
      vi.useFakeTimers();
      sqlParseMock.mockImplementation(fromTable);
    });
    afterEach(() => {
      vi.useRealTimers();
      sqlParseMock.mockReset();
      getStreamMock.mockReset();
      getStreamMock.mockResolvedValue(STREAM_SCHEMA);
    });

    it("follows the FROM table again after a stream that does not exist", async () => {
      wrapper = mountAlert();
      await settle();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      getStreamMock.mockImplementation((name: string) =>
        name === "missing_stream"
          ? Promise.reject(new Error("Stream not found"))
          : Promise.resolve(STREAM_SCHEMA),
      );

      form.setFieldValue("query_condition.sql", 'SELECT count(*) FROM "missing_stream"');
      await settle();
      expect(form.state.values.stream_name).toBe("missing_stream");

      form.setFieldValue("query_condition.sql", 'SELECT count(*) FROM "other_stream"');
      await settle();
      expect(form.state.values.stream_name).toBe("other_stream");
    });

    it("keeps the saved stream when an edit changes the FROM table", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          name: "existing_sql_alert",
          description: "",
          stream_type: "logs",
          stream_name: "default",
          is_real_time: false,
          query_condition: { type: "sql", sql: 'SELECT count(*) FROM "default"' },
          trigger_condition: {
            period: 10,
            operator: ">=",
            frequency: 10,
            cron: "",
            threshold: 5,
            silence: 10,
            frequency_type: "minutes",
            timezone: "UTC",
          },
          destinations: ["email"],
        },
        destinations: [{ name: "email" }],
      });
      await settle();
      const form = wrapper.vm.form;

      form.setFieldValue("query_condition.sql", 'SELECT count(*) FROM "other_stream"');
      await settle();

      expect(form.state.values.stream_name).toBe("default");
    });
  });

  describe("AutoResolve under Advanced settings", () => {
    const zoConfig = store.state.zoConfig;
    const isEnterprise = config.isEnterprise;
    const SECTION = '[data-test="alert-form-autoresolve"]';
    const SAVE_FIRST = '[data-test="alert-form-autoresolve-save-first"]';
    const attached = autoresolveSaved({
      triggers: [autoresolveSavedTrigger({ alert_id: "a1", alert_name: "saved_alert" })],
    });

    beforeEach(() => {
      config.isEnterprise = "true";
      store.state.zoConfig = { ...zoConfig, autoresolve_enabled: true };
      vi.spyOn(autoresolveService, "getSummary").mockResolvedValue(
        axiosReply(autoresolveSummary()),
      );
      vi.spyOn(autoresolveService, "listRuns").mockResolvedValue(
        axiosReply({ runs: [], total: 0 }),
      );
      vi.spyOn(autoresolveService, "listSaved").mockImplementation(async (_org, filter) =>
        axiosReply({ autoresolve: filter?.alertId === "a1" ? [attached] : [] }),
      );
    });
    afterEach(() => {
      config.isEnterprise = isEnterprise;
      store.state.zoConfig = zoConfig;
      queryClient.clear();
      vi.restoreAllMocks();
    });

    it("asks a new alert to be saved first, and leaves when its type becomes real-time", async () => {
      wrapper = mountAlert();
      await flushPromises();
      expect(wrapper.find('[data-tab-pane="advanced"]').find(SAVE_FIRST).exists()).toBe(true);

      await wrapper.find('[data-test="add-alert-type-tab-true"]').trigger("click");
      await flushPromises();
      expect(wrapper.find(SECTION).exists()).toBe(false);

      await wrapper.find('[data-test="add-alert-type-tab-false"]').trigger("click");
      await flushPromises();
      expect(wrapper.find(SAVE_FIRST).exists()).toBe(true);
    });

    it("lists the AutoResolves of the saved alert being edited", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          id: "a1",
          name: "saved_alert",
          stream_type: "logs",
          stream_name: "_rundata",
          is_real_time: false,
          creates_incident: true,
          query_condition: { type: "custom", conditions: [], sql: "", promql: "" },
          trigger_condition: {
            period: 10,
            operator: ">=",
            frequency: 10,
            threshold: 3,
            silence: 10,
            frequency_type: "minutes",
            timezone: "UTC",
          },
          destinations: ["dest1"],
        },
      });
      await flushPromises();

      const section = wrapper.find('[data-tab-pane="advanced"]').find(SECTION);
      expect(section.find(SAVE_FIRST).exists()).toBe(false);
      const row = section.find('[data-test="alert-autoresolve-row-s1"]');
      expect(row.find('[data-test="alert-autoresolve-row-name"]').text()).toBe(
        "Restart payments pods",
      );
      expect(row.find('[data-test="alert-autoresolve-row-starts"]').text()).toContain(
        "Starts after the incident analysis",
      );
    });
  });
});
