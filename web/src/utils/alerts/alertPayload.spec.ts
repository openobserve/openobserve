// Copyright 2026 OpenObserve Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { describe, it, expect } from "vitest";
import { getAlertPayload } from "./alertPayload";

describe("alertPayload", () => {
  describe("getAlertPayload", () => {
    const createBaseFormData = () => ({
      name: "Test Alert",
      description: "  Test Description  ",
      is_real_time: "false",
      trigger_condition: {
        threshold: "100",
        period: "5",
        frequency: "60",
        silence: "300",
      },
      context_attributes: [
        { key: "env", value: "production" },
        { key: "service", value: "api" },
      ],
      query_condition: {
        type: "sql",
        conditions: [],
        sql: "SELECT * FROM logs",
        aggregation: { field: "count" },
        promql_condition: { query: "up" },
        vrl_function: "",
      },
      stream_name: "default",
      stream_type: "logs",
      uuid: "temp-uuid-123",
    });

    const createBaseContext = (overrides = {}) => ({
      store: {
        state: {
          selectedOrganization: { identifier: "test-org" },
          userInfo: { email: "test@example.com" },
        },
      },
      isAggregationEnabled: { value: false },
      getSelectedTab: { value: "sql" },
      beingUpdated: false,
      ...overrides,
    });

    it.each([
      ["true", false, false],
      ["false", true, false],
      // Editing an alert saved with creates_incident on: real-time saves it off, scheduled keeps it.
      ["true", false, true],
      ["false", true, true],
    ])(
      "is_real_time=%s sends creates_incident=%s from a ticked form (editing: %s)",
      (isRealTime, expected, beingUpdated) => {
        const form = { ...createBaseFormData(), is_real_time: isRealTime, creates_incident: true };
        const payload = getAlertPayload(form as any, createBaseContext({ beingUpdated }) as any);
        expect(payload.creates_incident).toBe(expected);
      },
    );

    it.each([0, 0.5, 4])(
      "normalizes rule Multi only with positive pending (%s minutes)",
      (pending) => {
        const formData = {
          ...createBaseFormData(),
          pending_period_sec: pending,
          query_condition: {
            ...createBaseFormData().query_condition,
            type: "promql",
            promql_rule_mode: true,
            promql_multi_alert: false,
            promql: "up",
            promql_condition: null,
          },
        };
        const payload = getAlertPayload(
          formData,
          createBaseContext({ getSelectedTab: { value: "promql" } }),
        );
        expect(payload.pending_period_sec).toBe(pending * 60);
        expect(payload.query_condition.promql_multi_alert).toBe(pending > 0);
      },
    );

    it.each([
      ["  https://wiki.example.com/rb  ", "https://wiki.example.com/rb"],
      ["", undefined],
      ["   ", undefined],
      [null, undefined],
    ])("sends runbook %j as %j, so a cleared one is removed", (runbook, expected) => {
      const payload = getAlertPayload(
        { ...createBaseFormData(), runbook_url: runbook },
        createBaseContext({ beingUpdated: true }),
      );

      expect(payload.runbook_url).toBe(expected);
      expect("runbook_url" in payload).toBe(expected !== undefined);
    });

    it("should transform form data to API payload", () => {
      const formData = createBaseFormData();
      const context = createBaseContext();

      const payload = getAlertPayload(formData, context);

      expect(payload).toBeDefined();
      expect(payload.name).toBe("Test Alert");
      expect(payload.is_real_time).toBe(false);
      expect(payload.uuid).toBeUndefined(); // Should be deleted
      expect(payload.context_attributes).toHaveProperty("env");
      expect(payload.context_attributes.env).toBe("production");
    });

    // ── Form-only keys must NOT reach the backend ───────────────────────────
    // getAlertPayload cloneDeep()s the WHOLE form value set, so every key the
    // OForm migration seeded into the form leaks unless explicitly dropped.
    // Pre-migration formData had none of these (Rule ④ payload parity).
    it("strips the form-only keys (_ui / _meta / logGroupBy)", () => {
      const formData: any = {
        ...createBaseFormData(),
        // Display-only: the "Check every" value the user sees (2 = 2 hours).
        // The real value is trigger_condition.frequency (120 minutes).
        _ui: { checkEvery: 2 },
        _meta: {
          tab: "sql",
          isRealTime: "false",
          isEventBased: true,
          selectedFunction: "total_events",
          frequencyMode: "hours",
          hasConditions: false,
          hasGroupBy: false,
          aggregationEnabled: false,
          minAutoRefreshInterval: 300,
        },
        logGroupBy: ["field1"],
      };
      const context = createBaseContext();

      const payload = getAlertPayload(formData, context);

      expect(payload._ui).toBeUndefined();
      expect(payload._meta).toBeUndefined();
      expect(payload.logGroupBy).toBeUndefined();
      expect(Object.keys(payload)).not.toContain("_ui");
      expect(Object.keys(payload)).not.toContain("_meta");
      expect(Object.keys(payload)).not.toContain("logGroupBy");
      // The real (stored, MINUTES) frequency still ships.
      expect(payload.trigger_condition.frequency).toBe(60);
    });

    it("does not mutate the caller form data when stripping form-only keys", () => {
      const formData: any = {
        ...createBaseFormData(),
        _ui: { checkEvery: 2 },
        _meta: { frequencyMode: "hours" },
        logGroupBy: ["field1"],
      };

      getAlertPayload(formData, createBaseContext());

      // The form is the source of truth — the payload build must not strip the
      // live form's own display state.
      expect(formData._ui).toEqual({ checkEvery: 2 });
      expect(formData._meta).toEqual({ frequencyMode: "hours" });
      expect(formData.logGroupBy).toEqual(["field1"]);
    });

    it("should convert string trigger conditions to integers", () => {
      const formData = createBaseFormData();
      const context = createBaseContext();

      const payload = getAlertPayload(formData, context);

      expect(payload.trigger_condition.threshold).toBe(100);
      expect(payload.trigger_condition.period).toBe(5);
      expect(payload.trigger_condition.frequency).toBe(60);
      expect(payload.trigger_condition.silence).toBe(300);
      expect(typeof payload.trigger_condition.threshold).toBe("number");
    });

    it("coerces keep_firing_for, which the number input hands back as a string", () => {
      // An uncoerced "60" is refused by serde before the field's own 0..=86400
      // rule runs, so the user sees a deserialization error instead of the cap.
      const formData: any = createBaseFormData();
      formData.keep_firing_for = "60";

      const payload = getAlertPayload(formData, createBaseContext());

      expect(payload.keep_firing_for).toBe(60);
      expect(typeof payload.keep_firing_for).toBe("number");
    });

    it("sends 0 for keep_firing_for when the field was never touched", () => {
      const formData: any = createBaseFormData();
      delete formData.keep_firing_for;

      expect(getAlertPayload(formData, createBaseContext()).keep_firing_for).toBe(0);
    });

    it("should trim the description", () => {
      const formData = createBaseFormData();
      const context = createBaseContext();

      const payload = getAlertPayload(formData, context);

      expect(payload.description).toBe("Test Description");
    });

    it("should handle real-time alerts and set type to custom", () => {
      const formData = createBaseFormData();
      formData.is_real_time = "true";
      const context = createBaseContext();

      const payload = getAlertPayload(formData, context);

      expect(payload.is_real_time).toBe(true);
      expect(payload.query_condition.type).toBe("custom");
    });

    it("should clear aggregation when not enabled", () => {
      const formData = createBaseFormData();
      const context = createBaseContext({ isAggregationEnabled: { value: false } });

      const payload = getAlertPayload(formData, context);

      expect(payload.query_condition.aggregation).toBeNull();
    });

    it("should keep aggregation when enabled and tab is custom", () => {
      const formData = createBaseFormData();
      const context = createBaseContext({
        isAggregationEnabled: { value: true },
        getSelectedTab: { value: "custom" },
      });

      const payload = getAlertPayload(formData, context);

      expect(payload.query_condition.aggregation).toEqual({ field: "count" });
    });

    it("should clear aggregation when tab is not custom even if enabled", () => {
      const formData = createBaseFormData();
      const context = createBaseContext({
        isAggregationEnabled: { value: true },
        getSelectedTab: { value: "sql" },
      });

      const payload = getAlertPayload(formData, context);

      expect(payload.query_condition.aggregation).toBeNull();
    });

    // having.value / promql_condition.value reach getAlertPayload as the RAW
    // STRING the input produced (OFormInput's field.handleChange commits after
    // QueryConfig's Number()-coercing handler and overwrites it). Pre-migration
    // both went out as numbers, and nothing else rescues them — so these assert
    // the TYPE, not just the value. Verified live: before the fix the POST body
    // carried "value":"5".
    describe("numeric value types (string-vs-number parity with main)", () => {
      const aggFormData = (havingValue: any) => {
        const f = createBaseFormData();
        f.query_condition.type = "custom";
        f.query_condition.aggregation = {
          function: "avg",
          group_by: ["cloud_provider"],
          having: { column: "cpu_usage_percent", operator: ">=", value: havingValue },
        } as any;
        return f;
      };
      const aggContext = () =>
        createBaseContext({
          isAggregationEnabled: { value: true },
          getSelectedTab: { value: "custom" },
        });

      it("coerces aggregation.having.value from the input string to a number", () => {
        const payload = getAlertPayload(aggFormData("5"), aggContext());
        expect(payload.query_condition.aggregation.having.value).toBe(5);
        expect(typeof payload.query_condition.aggregation.having.value).toBe("number");
      });

      it("keeps having.value zero-safe (0 must not become null/omitted)", () => {
        const payload = getAlertPayload(aggFormData("0"), aggContext());
        expect(payload.query_condition.aggregation.having.value).toBe(0);
      });

      it("passes an empty having.value through untouched (no silent 0)", () => {
        const payload = getAlertPayload(aggFormData(""), aggContext());
        expect(payload.query_condition.aggregation.having.value).toBe("");
      });

      it("coerces promql_condition.value from the input string to a number", () => {
        const formData = createBaseFormData();
        formData.query_condition.promql_condition = {
          column: "value",
          operator: ">=",
          value: "5",
        } as any;
        const context = createBaseContext({ getSelectedTab: { value: "promql" } });

        const payload = getAlertPayload(formData, context);

        expect(payload.query_condition.promql_condition.value).toBe(5);
        expect(typeof payload.query_condition.promql_condition.value).toBe("number");
      });

      it("keeps promql_condition.value zero-safe", () => {
        const formData = createBaseFormData();
        formData.query_condition.promql_condition = {
          column: "value",
          operator: ">=",
          value: "0",
        } as any;
        const context = createBaseContext({ getSelectedTab: { value: "promql" } });

        const payload = getAlertPayload(formData, context);

        expect(payload.query_condition.promql_condition.value).toBe(0);
      });

      // NaN would JSON-serialize to null and the backend would reject it.
      it("passes a non-numeric value through rather than shipping NaN", () => {
        const payload = getAlertPayload(aggFormData("abc"), aggContext());
        expect(payload.query_condition.aggregation.having.value).toBe("abc");
      });
    });

    it("should clear conditions for sql tab", () => {
      const formData = createBaseFormData();
      formData.query_condition.conditions = [{ field: "level", operator: "=", value: "error" }];
      const context = createBaseContext({ getSelectedTab: { value: "sql" } });

      const payload = getAlertPayload(formData, context);

      expect(payload.query_condition.conditions).toEqual([]);
    });

    it("should clear conditions for promql tab", () => {
      const formData = createBaseFormData();
      formData.query_condition.conditions = [{ field: "level", operator: "=", value: "error" }];
      const context = createBaseContext({ getSelectedTab: { value: "promql" } });

      const payload = getAlertPayload(formData, context);

      expect(payload.query_condition.conditions).toEqual([]);
    });

    it("should clear promql_condition for sql tab", () => {
      const formData = createBaseFormData();
      const context = createBaseContext({ getSelectedTab: { value: "sql" } });

      const payload = getAlertPayload(formData, context);

      expect(payload.query_condition.promql_condition).toBeNull();
    });

    it("should clear promql_condition for custom tab", () => {
      const formData = createBaseFormData();
      const context = createBaseContext({ getSelectedTab: { value: "custom" } });

      const payload = getAlertPayload(formData, context);

      expect(payload.query_condition.promql_condition).toBeNull();
    });

    // A PromQL alert never runs its SQL (the backend reads `sql` only for SQL
    // alerts), so the stored query survives the save, as it does for Builder.
    it("keeps the stored sql for promql tab", () => {
      const formData = createBaseFormData();
      formData.query_condition.sql = 'SELECT count(*) FROM "cpu_usage"';
      const context = createBaseContext({ getSelectedTab: { value: "promql" } });

      const payload = getAlertPayload(formData, context);

      expect(payload.query_condition.sql).toBe('SELECT count(*) FROM "cpu_usage"');
    });

    // Compare-with-Past windows only run with SQL; the form keeps them on other tabs.
    describe("multi_time_range", () => {
      const windows = [{ offSet: "1h" }];
      const withWindows = (type: string) => {
        const formData = createBaseFormData();
        return {
          ...formData,
          query_condition: { ...formData.query_condition, type, multi_time_range: windows },
        };
      };

      it.each(["custom", "promql"])("sends no windows for a %s alert", (type) => {
        const context = createBaseContext({ getSelectedTab: { value: type } });

        const payload = getAlertPayload(withWindows(type), context);

        expect(payload.query_condition.multi_time_range).toEqual([]);
      });

      it("keeps the windows for a sql alert", () => {
        const payload = getAlertPayload(withWindows("sql"), createBaseContext());

        expect(payload.query_condition.multi_time_range).toEqual(windows);
      });
    });

    it("should base64 encode vrl_function when present", () => {
      const formData = createBaseFormData();
      formData.query_condition.vrl_function = '  .message = "test"  ';
      const context = createBaseContext();

      const payload = getAlertPayload(formData, context);

      // b64EncodeUnicode uses URL-safe base64 encoding with . instead of =
      // So btoa('.message = "test"') = "Lm1lc3NhZ2UgPSAidGVzdCI=" becomes "Lm1lc3NhZ2UgPSAidGVzdCI."
      expect(payload.query_condition.vrl_function).toBe("Lm1lc3NhZ2UgPSAidGVzdCI.");
    });

    it("should set createdAt and owner for new alerts", () => {
      const formData = createBaseFormData();
      const context = createBaseContext({ beingUpdated: false });

      const payload = getAlertPayload(formData, context);

      expect(payload.createdAt).toBeDefined();
      expect(payload.owner).toBe("test@example.com");
      expect(payload.lastTriggeredAt).toBeDefined();
      expect(payload.lastEditedBy).toBe("test@example.com");
    });

    it("should set updatedAt for existing alerts", () => {
      const formData = createBaseFormData();
      const context = createBaseContext({ beingUpdated: true });

      const payload = getAlertPayload(formData, context);

      expect(payload.updatedAt).toBeDefined();
      expect(payload.lastEditedBy).toBe("test@example.com");
      expect(payload.createdAt).toBeUndefined();
    });

    it("drops context attributes without a key and keeps an empty value", () => {
      const formData = createBaseFormData();
      formData.context_attributes = [
        { key: "valid", value: "value" },
        { key: "", value: "no-key" },
        { key: "no-value", value: "" },
        { key: "  ", value: "  " },
      ];
      const context = createBaseContext();

      const payload = getAlertPayload(formData, context);

      expect(payload.context_attributes).toEqual({ valid: "value", "no-value": "" });
    });

    it.each([
      [1.5, 90],
      ["1.5", 90],
      [0.25, 15],
      [2, 120],
    ])("sends a %s minute pending period as %s seconds, unrounded", (minutes, seconds) => {
      const formData = { ...createBaseFormData(), pending_period_sec: minutes };
      expect(getAlertPayload(formData as any, createBaseContext()).pending_period_sec).toBe(
        seconds,
      );
    });

    describe("notify_on_warning, which the form has no control for", () => {
      const withFlag = (flag: unknown) => ({
        ...createBaseFormData(),
        trigger_condition: { ...createBaseFormData().trigger_condition, notify_on_warning: flag },
      });

      it.each([false, true])("keeps a stored %s on update", (flag) => {
        const payload = getAlertPayload(
          withFlag(flag) as any,
          createBaseContext({ beingUpdated: true }),
        );
        expect(payload.trigger_condition.notify_on_warning).toBe(flag);
      });

      it("omits it on create, so the backend default applies", () => {
        const payload = getAlertPayload(withFlag(false) as any, createBaseContext());
        expect(payload.trigger_condition).not.toHaveProperty("notify_on_warning");
      });

      it("omits a non-boolean on update", () => {
        const payload = getAlertPayload(
          withFlag(undefined) as any,
          createBaseContext({ beingUpdated: true }),
        );
        expect(payload.trigger_condition).not.toHaveProperty("notify_on_warning");
      });
    });

    it("drops the GET's read-only folder_name", () => {
      const formData = { ...createBaseFormData(), folder_id: "f1", folder_name: "Payments" };
      const payload = getAlertPayload(formData as any, createBaseContext({ beingUpdated: true }));
      expect(payload).not.toHaveProperty("folder_name");
    });

    it("should handle empty context attributes array", () => {
      const formData = createBaseFormData();
      formData.context_attributes = [];
      const context = createBaseContext();

      const payload = getAlertPayload(formData, context);

      expect(payload.context_attributes).toEqual({});
    });

    it("should preserve original formData by using deep clone", () => {
      const formData = createBaseFormData();
      const originalUuid = formData.uuid;
      const context = createBaseContext();

      getAlertPayload(formData, context);

      // Original formData should not be modified
      expect(formData.uuid).toBe(originalUuid);
    });

    // ── Feature 5: SLO alerts (§6b.6) ────────────────────────────────────
    //
    // The backend enforces `query_type == slo` IFF `slo_condition` is present
    // (both directions). The payload builder is where that invariant is
    // actually satisfied, so these pin both halves.

    const sloCondition = () => ({
      slo_id: "slo123",
      kind: "burn_rate",
      operator: ">",
      critical: 14.4,
      warning: 6,
      long_window_secs: 3600,
      short_window_secs: 300,
      multi_alert: false,
    });

    const createSloFormData = () => ({
      ...createBaseFormData(),
      query_condition: {
        type: "slo",
        conditions: [],
        sql: "",
        aggregation: { field: "count" },
        promql_condition: null,
        slo_condition: sloCondition(),
        vrl_function: "",
      },
    });

    it("carries the slo_condition through for an SLO alert", () => {
      const payload = getAlertPayload(
        createSloFormData(),
        createBaseContext({ getSelectedTab: { value: "slo" } }),
      );
      expect(payload.query_condition.type).toBe("slo");
      expect(payload.query_condition.slo_condition).toEqual(sloCondition());
    });

    it("resets the count gate to its defaults for an SLO alert", () => {
      // SA-4: an SLO alert has no count axis, and the backend REJECTS a
      // non-default threshold/operator rather than ignoring it. The form
      // carries the Builder's defaults (">=" / 3) even in SLO mode, where no
      // count-gate field is rendered at all — so without this reset every
      // SLO alert created through the UI fails to save with "SLO alerts have
      // no count gate", an error the user has no field to act on.
      const formData = createSloFormData() as any;
      formData.trigger_condition.operator = ">=";
      formData.trigger_condition.threshold = "3";
      formData.trigger_condition.warning_threshold = 5;

      const payload = getAlertPayload(
        formData,
        createBaseContext({ getSelectedTab: { value: "slo" } }),
      );

      // Must equal TriggerCondition::default(): Operator::EqualTo is "=" and
      // threshold is 0.
      expect(payload.trigger_condition.operator).toBe("=");
      expect(payload.trigger_condition.threshold).toBe(0);
      expect(payload.trigger_condition.warning_threshold ?? null).toBeNull();
    });

    it("leaves the count gate alone for a non-SLO alert", () => {
      const formData = createBaseFormData() as any;
      formData.trigger_condition.operator = ">=";

      const payload = getAlertPayload(
        formData,
        createBaseContext({ getSelectedTab: { value: "sql" } }),
      );

      expect(payload.trigger_condition.operator).toBe(">=");
      expect(payload.trigger_condition.threshold).toBe(100);
    });

    it("drops a stale slo_condition from a non-SLO alert", () => {
      // Switching the query mode away from SLO must not leave the condition
      // behind: the backend rejects a condition on a non-SLO alert outright,
      // so a stale one makes the alert unsavable with a confusing message.
      const formData = createBaseFormData() as any;
      formData.query_condition.slo_condition = sloCondition();
      const payload = getAlertPayload(
        formData,
        createBaseContext({ getSelectedTab: { value: "sql" } }),
      );
      expect(payload.query_condition.slo_condition).toBeNull();
    });

    it("clears query artifacts an SLO alert must not carry", () => {
      // An SLO alert runs no query at all — a leftover SQL string or builder
      // condition would be stored and then never read.
      const formData = createSloFormData() as any;
      formData.query_condition.sql = "SELECT * FROM logs";
      formData.query_condition.conditions = [{ column: "x" }];
      const payload = getAlertPayload(
        formData,
        createBaseContext({ getSelectedTab: { value: "slo" } }),
      );
      expect(payload.query_condition.sql).toBe("");
      expect(payload.query_condition.conditions).toEqual([]);
      expect(payload.query_condition.promql_condition).toBeNull();
      expect(payload.query_condition.aggregation).toBeNull();
    });
  });
});
