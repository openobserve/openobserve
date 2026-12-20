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

// Spec for AnomalyDetectionConfig (the "Detection Config" step of the anomaly
// wizard) —
// the real <OForm> the migration introduced: per-mode required validation, the
// two §4-restored rules (training_window_days ≥1, detection_function required —
// each only where its control renders), z.coerce.number typing + write-back
// egress, the custom_sql bare-Monaco bridge with submission-gated errors (R3),
// the filters[] field-array keying (rendered-inputs delete test), and the
// exposed validate() surface the parent (useAlertForm) still calls to gate
// Next/Save. The data-preview chart lives in AnomalyDataPreview.spec.ts.
//
// The step OWNS its <OForm> (Rule ③ useOForm owner) and returns `form` from
// setup(), so the TanStack form is reachable as `(wrapper.vm as any).form`.
// Submits are awaited deterministically via `await form.handleSubmit()`.

import { describe, expect, it, afterEach, vi } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import { computed, nextTick, reactive, ref } from "vue";
import store from "@/test/unit/helpers/store";
import i18n from "@/locales";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import { firstFieldError } from "@/lib/forms/Form/fieldError";
import streamService from "@/services/stream";

// vi.mock must be hoisted — declared before component import
vi.mock("@/services/stream", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      schema: vi.fn().mockResolvedValue({ data: { schema: [] } }),
    },
  });
});

// The stored-value lookup the field-value resolver ends at. Stubbed so the
// resolver tests can assert the composite key it was asked for without an
// IndexedDB in jsdom. useSuggestions imports nothing else from this module.
// vi.hoisted, because vi.mock is lifted above ordinary declarations.
const { getFieldValuesForSuggestion } = vi.hoisted(() => ({
  getFieldValuesForSuggestion: vi.fn(async () => ["ERROR", "INFO"]),
}));
vi.mock("@/composables/fieldValueStore", () => ({
  getFieldValuesForSuggestion,
  requestFieldValues: vi.fn().mockResolvedValue([]),
  fieldValuesUnavailable: vi.fn(() => false),
}));

vi.mock("@/components/QueryEditor.vue", () => ({
  default: {
    template: '<div data-test="query-editor" />',
    props: ["query", "editorId", "language", "readOnly", "showAutoComplete", "hideNlToggle"],
  },
}));

import AnomalyDetectionConfig from "./AnomalyDetectionConfig.vue";
import {
  anomalyDetectionConfigDefaults,
  anomalyBandGrouping,
  anomalyTrainingFact,
  anomalyBandWidthPrefill,
  anomalyExpectedGroupingKey,
  anomalyNoticeBadgeKeys,
  isAnomalyDataReadinessStatus,
  anomalyCanCheckDataNow,
  anomalySensitivityModel,
  anomalyWindowCounts,
  anomalyWindowPct,
  anomalyWindowShareErrors,
  anomalySqlReadsStream,
  buildAnomalyDefaultSql,
  isAnomalyDefaultSql,
  lookBackWindowFloorSeconds,
} from "./AnomalyDetectionConfig.schema";
import enLocale from "@/locales/languages/en-US.json";
import {
  ALERT_SETTING_TIERS_KEY,
  useAlertSettingTiers,
} from "@/composables/alerts/useAlertSettingTiers";
import { alertTierContext, tierAvailable, tierIsSet } from "@/components/alerts/alertSettingTiers";
import { ALERT_FORM_CONTEXT_KEY } from "@/components/alerts/alertFormContext";
import { anomalyBandPayload, defaultAnomalyConfig } from "@/composables/useAlertForm";

// ---------------------------------------------------------------------------
// Mount factory — keeps stubs and global plugins in one place
// ---------------------------------------------------------------------------
function buildConfig(configOverrides: Record<string, unknown> = {}) {
  return {
    query_mode: "filters",
    stream_name: "my_stream",
    stream_type: "logs",
    histogram_interval_value: 5,
    histogram_interval_unit: "m",
    detection_function: "count",
    detection_function_field: "",
    filters: [] as Array<{ field: string; operator: string; value: string }>,
    custom_sql: "",
    schedule_interval_value: 1,
    schedule_interval_unit: "h",
    // Above the schedule+histogram floor (1h + 5m) so unrelated tests stay floor-clean.
    detection_window_value: 2,
    detection_window_unit: "h",
    training_window_days: 7,
    threshold: 97,
    ...configOverrides,
  };
}

const mountOptions = {
  global: {
    plugins: [store, i18n],
    stubs: {
      QueryEditor: true,
    },
  },
};

function mountConfig(
  configOverrides: Record<string, unknown> = {},
  extraProps: Record<string, unknown> = {},
) {
  return mount(AnomalyDetectionConfig, {
    ...mountOptions,
    props: { config: buildConfig(configOverrides), ...extraProps },
  });
}

/** Like mountConfig but also returns the config object (the write-back egress
 * target — mutated in place by the form → props.config watch). */
function mountReturning(configOverrides: Record<string, unknown> = {}) {
  const config = buildConfig(configOverrides);
  const wrapper = mount(AnomalyDetectionConfig, {
    ...mountOptions,
    props: { config },
  });
  return { wrapper, config };
}

// The TanStack form the step owns (returned from setup()).
const getForm = (w: VueWrapper): any => (w.vm as any).form;

// First error message routed to a field (schema issue objects → .message).
const fieldError = (w: VueWrapper, name: string): string | undefined =>
  firstFieldError(getForm(w).getFieldMeta(name)?.errors);

// Field names on the filter chips, in render order.
const renderedFilterFields = (w: VueWrapper): string[] =>
  w
    .findAll('[data-test^="anomaly-filter-builder-chip-"]')
    .map((c) => c.attributes("data-test")!.replace("anomaly-filter-builder-chip-", ""))
    .filter((key) => !/-(field|operator|value|remove)$/.test(key));

// The sensitivity tiers, in render order: Auto, then Conservative, Balanced, Aggressive (band width in σ).
const SENSITIVITY_TIERS = ["auto", 4, 3, 2.5];

// data-state of each tier button. A missing button reads as undefined so a
// "no tier is active" assertion cannot pass just because nothing rendered.
const tierStates = (w: VueWrapper): Array<string | undefined> =>
  SENSITIVITY_TIERS.map((value) => {
    const button = w.find(`[data-test="anomaly-sensitivity-tier-${value}"]`);
    return button.exists() ? button.attributes("data-state") : undefined;
  });

// The level <input> (data-test lands on the OInput wrapper div).
const levelInput = (w: VueWrapper) => w.find('[data-test="anomaly-sensitivity-level"] input');

// Pinned so the range message is proven to be the translated one, not zod's raw default.
const RANGE_MESSAGE = "Enter a band width from 1 to 10.";

const sensitivityHintText = (w: VueWrapper): string | undefined => {
  const hint = w.find('[data-test="anomaly-sensitivity-hint"]');
  return hint.exists() ? hint.text() : undefined;
};

// The filter sentence folds the builder away; Change (or "+ Add filter" when empty) opens it.
async function openFilters(w: VueWrapper) {
  const change = w.find('[data-test="add-alert-filter-sentence-change"]');
  await (change.exists() ? change : w.find('[data-test="add-alert-add-filters"]')).trigger("click");
  await flushPromises();
}

// Sensitivity reads "Auto" with Change until opened; the tiers and level live inside after Change.
async function openSensitivity(w: VueWrapper) {
  const change = w.find('[data-test="anomaly-sensitivity-row-change"]');
  if (change.exists()) await change.trigger("click");
  await flushPromises();
}

// A valid custom SQL query (aliases time_bucket, NOT the timestamp column).
const VALID_CUSTOM_SQL =
  "SELECT histogram(_timestamp, '5m') AS time_bucket, count(*) AS value FROM \"events\" GROUP BY time_bucket ORDER BY time_bucket";

// ===========================================================================
describe("AnomalyDetectionConfig", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  // =========================================================================
  // =========================================================================
  // OForm behavior — the real <OForm> the migration introduced
  // =========================================================================
  describe("OForm — a fully valid form passes and does not block", () => {
    it("filters mode: valid config → isValid true, validate() true", async () => {
      wrapper = mountConfig();
      await flushPromises();
      const form = getForm(wrapper);

      await form.handleSubmit();
      await nextTick();

      expect(form.state.isValid).toBe(true);
      await expect((wrapper.vm as any).validate()).resolves.toBe(true);
    });

    it("custom_sql mode: valid SQL → isValid true", async () => {
      wrapper = mountConfig({
        query_mode: "custom_sql",
        stream_name: "events",
        custom_sql: VALID_CUSTOM_SQL,
      });
      await flushPromises();
      const form = getForm(wrapper);

      await form.handleSubmit();
      await nextTick();

      expect(form.state.isValid).toBe(true);
    });
  });

  describe("OForm — per-mode empty-required blocks submit (errors only post-submit)", () => {
    it("filters mode: empty numeric interval → coerced to 0, blocked, error post-submit", async () => {
      wrapper = mountConfig();
      await flushPromises();
      const form = getForm(wrapper);

      // pre-submit: submit-then-change timing → no errors surfaced yet
      expect(form.state.submissionAttempts).toBe(0);
      expect((form.getFieldMeta("detection_window_value")?.errors ?? []).length).toBe(0);

      form.setFieldValue("detection_window_value", ""); // OFormInput emits ""
      await form.handleSubmit();
      await nextTick();

      expect(form.state.isValid).toBe(false); // "" → coerce 0 → min(1) fails
      expect(fieldError(wrapper, "detection_window_value")).toBe("Field is required!");
      // validate() (the exposed surface) blocks Next/Save
      await expect((wrapper.vm as any).validate()).resolves.toBe(false);
    });

    it("custom_sql mode: empty SQL → blocked, and NOTHING renders pre-submit (R3)", async () => {
      wrapper = mountConfig({
        query_mode: "custom_sql",
        stream_name: "",
        custom_sql: "",
      });
      await flushPromises();
      const form = getForm(wrapper);

      // R3: before the first submit the bare-Monaco error gate is closed
      expect((wrapper.vm as any).showSqlErrors).toBe(false);

      await form.handleSubmit();
      await nextTick();

      expect(form.state.isValid).toBe(false);
      expect((wrapper.vm as any).showSqlErrors).toBe(true);
    });
  });

  // =========================================================================
  // §4 RESTORE 1 — training_window_days ≥ 1 ("Minimum 1 day").
  // Always-rendered control → the rule applies in BOTH query modes (its
  // applicable scope), so it is an unconditional base-field rule, NOT
  // mode-gated. Prove it fires in both modes.
  // =========================================================================
  describe("§4 restore — training_window_days ≥ 1 (Minimum 1 day)", () => {
    it("filters mode: value < 1 → 'Minimum 1 day' + blocked", async () => {
      wrapper = mountConfig();
      await flushPromises();
      const form = getForm(wrapper);

      form.setFieldValue("training_window_days", 0);
      await form.handleSubmit();
      await nextTick();

      expect(form.state.isValid).toBe(false);
      expect(fieldError(wrapper, "training_window_days")).toBe("Minimum 1 day");
      await expect((wrapper.vm as any).validate()).resolves.toBe(false);
    });

    it("custom_sql mode: value < 1 → still blocked (rule is unconditional)", async () => {
      wrapper = mountConfig({
        query_mode: "custom_sql",
        stream_name: "events",
        custom_sql: VALID_CUSTOM_SQL,
      });
      await flushPromises();
      const form = getForm(wrapper);

      // sanity: everything else valid → the ONLY failing rule is training window
      form.setFieldValue("training_window_days", 0);
      await form.handleSubmit();
      await nextTick();

      expect(form.state.isValid).toBe(false);
      expect(fieldError(wrapper, "training_window_days")).toBe("Minimum 1 day");
    });

    it("string '0' from the number input is coerced (z.coerce.number) and rejected", async () => {
      wrapper = mountConfig();
      await flushPromises();
      const form = getForm(wrapper);

      form.setFieldValue("training_window_days", "0"); // input emits a string
      await form.handleSubmit();
      await nextTick();

      expect(form.state.isValid).toBe(false);
      expect(fieldError(wrapper, "training_window_days")).toBe("Minimum 1 day");
    });

    it("a valid training window (≥1) does not block", async () => {
      wrapper = mountConfig({ training_window_days: 14 });
      await flushPromises();
      const form = getForm(wrapper);

      await form.handleSubmit();
      await nextTick();

      expect(form.state.isValid).toBe(true);
    });
  });

  // =========================================================================
  // §4 RESTORE 2 — detection_function required, ONLY in filters mode (the
  // control does not render in custom_sql mode). Prove it fires in filters
  // mode and does NOT fire in custom_sql mode.
  // =========================================================================
  describe("§4 restore — detection_function required (filters mode only)", () => {
    it("filters mode: empty detection_function → 'Detection function is required' + blocked", async () => {
      wrapper = mountConfig();
      await flushPromises();
      const form = getForm(wrapper);

      form.setFieldValue("detection_function", "");
      await form.handleSubmit();
      await nextTick();

      expect(form.state.isValid).toBe(false);
      expect(fieldError(wrapper, "detection_function")).toBe("Detection function is required");
      await expect((wrapper.vm as any).validate()).resolves.toBe(false);
    });

    it("custom_sql mode: empty detection_function does NOT block (rule is mode-gated)", async () => {
      wrapper = mountConfig({
        query_mode: "custom_sql",
        stream_name: "events",
        custom_sql: VALID_CUSTOM_SQL,
      });
      await flushPromises();
      const form = getForm(wrapper);

      form.setFieldValue("detection_function", "");
      await form.handleSubmit();
      await nextTick();

      // detection_function is not a control in custom_sql mode → its required
      // rule must not fire; the form is otherwise valid.
      expect(form.state.isValid).toBe(true);
    });

    it("filters mode: non-count function requires detection_function_field", async () => {
      wrapper = mountConfig({
        detection_function: "avg",
        detection_function_field: "",
      });
      await flushPromises();
      const form = getForm(wrapper);

      await form.handleSubmit();
      await nextTick();

      expect(form.state.isValid).toBe(false);
      expect(fieldError(wrapper, "detection_function_field")).toBe("Field is required");
    });

    it("filters mode: count function does NOT require detection_function_field", async () => {
      wrapper = mountConfig({
        detection_function: "count",
        detection_function_field: "",
      });
      await flushPromises();
      const form = getForm(wrapper);

      await form.handleSubmit();
      await nextTick();

      expect(form.state.isValid).toBe(true);
    });
  });

  // =========================================================================
  // custom_sql bare-Monaco bridge — value bridged into the schema via
  // setFieldValue; timestamp-alias ban; submission-gated bare error divs (R3).
  // =========================================================================
  describe("custom_sql — bridged value, timestamp-alias ban, R3-gated error divs", () => {
    it("bridges the editor value into the form (onCustomSqlChange → setFieldValue)", async () => {
      wrapper = mountConfig({
        query_mode: "custom_sql",
        stream_name: "events",
        custom_sql: "",
      });
      await flushPromises();
      const form = getForm(wrapper);

      (wrapper.vm as any).onCustomSqlChange(VALID_CUSTOM_SQL);
      await nextTick();

      expect(form.state.values.custom_sql).toBe(VALID_CUSTOM_SQL);
      await form.handleSubmit();
      await nextTick();
      expect(form.state.isValid).toBe(true);
    });

    it("timestamp-column used as an alias is blocked, and its error div is R3-gated", async () => {
      const badSql =
        "SELECT histogram(_timestamp, '5m') AS _timestamp, count(*) AS value FROM \"events\" GROUP BY 1 ORDER BY 1";
      wrapper = mountConfig({
        query_mode: "custom_sql",
        stream_name: "events",
        custom_sql: badSql,
      });
      await flushPromises();
      const form = getForm(wrapper);

      // R3: pre-submit the alias error div (a bare, data-test-selectable div)
      // must NOT render even though the SQL is already invalid.
      expect(wrapper.find('[data-test="anomaly-custom-sql-timestamp-alias-error"]').exists()).toBe(
        false,
      );

      await form.handleSubmit();
      await nextTick();

      expect(form.state.isValid).toBe(false);
      // post-submit the gate opens and the div renders
      expect(wrapper.find('[data-test="anomaly-custom-sql-timestamp-alias-error"]').exists()).toBe(
        true,
      );
    });

    it("blocks a stored row whose query dropped its value column, and clears on the fix", async () => {
      const renamed = VALID_CUSTOM_SQL.replace("AS value", "AS p95_ms");
      wrapper = mountConfig(
        { query_mode: "custom_sql", stream_name: "events", custom_sql: renamed },
        { storedSqlFunction: { detection_function: "avg(p99_ms)" } },
      );
      await flushPromises();
      const form = getForm(wrapper);
      const error = () => wrapper.find('[data-test="anomaly-custom-sql-value-column-error"]');

      expect(error().exists()).toBe(false);
      await form.handleSubmit();
      await nextTick();
      expect(form.state.isValid).toBe(false);
      expect(error().text()).toContain("p99_ms");
      expect((wrapper.vm as any).hasSqlError).toBe(true);

      // The error clears on the edit itself, before any resubmit.
      (wrapper.vm as any).onCustomSqlChange(VALID_CUSTOM_SQL.replace("AS value", "AS p99_ms"));
      await nextTick();
      expect(error().exists()).toBe(false);
      expect((wrapper.vm as any).hasSqlError).toBe(false);

      await form.handleSubmit();
      await nextTick();
      expect(form.state.isValid).toBe(true);
    });

    it("a new custom_sql alert has no stored value column to check", async () => {
      wrapper = mountConfig({
        query_mode: "custom_sql",
        stream_name: "events",
        custom_sql: VALID_CUSTOM_SQL.replace("AS value", "AS p95_ms"),
      });
      await flushPromises();
      const form = getForm(wrapper);
      await form.handleSubmit();
      await nextTick();
      expect(form.state.isValid).toBe(true);
    });

    it("detection-window error div (kept data-test) is submission-gated", async () => {
      wrapper = mountConfig();
      await flushPromises();
      const form = getForm(wrapper);
      form.setFieldValue("detection_window_value", 0);
      await nextTick();

      // pre-submit: no error div
      expect(wrapper.find('[data-test="anomaly-detection-window-error"]').exists()).toBe(false);

      await form.handleSubmit();
      await nextTick();

      expect(wrapper.find('[data-test="anomaly-detection-window-error"]').exists()).toBe(true);
    });
  });

  // =========================================================================
  // Payload / egress typing (Rule ④ b) — numeric fields come out of OFormInput
  // as strings → z.coerce.number(); the write-back watch re-coerces so
  // props.config (which the parent's saveAnomalyDetection payload reads) keeps
  // NUMBER types.
  // =========================================================================
  describe("egress — write-back to props.config keeps number types", () => {
    it("string numeric input is written back to props.config as a number", async () => {
      const { wrapper: w, config } = mountReturning();
      wrapper = w;
      await flushPromises();
      const form = getForm(wrapper);

      form.setFieldValue("training_window_days", "10"); // string, as OFormInput emits
      form.setFieldValue("histogram_interval_value", "20");
      await flushPromises();
      await nextTick();

      expect(config.training_window_days).toBe(10);
      expect(typeof config.training_window_days).toBe("number");
      expect(config.histogram_interval_value).toBe(20);
      expect(typeof config.histogram_interval_value).toBe("number");
    });

    it("band_width is written back as a number", async () => {
      const config = defaultAnomalyConfig();
      wrapper = mount(AnomalyDetectionConfig, { ...mountOptions, props: { config } });
      await flushPromises();
      const form = getForm(wrapper);

      form.setFieldValue("band_width", 4);
      await flushPromises();
      await nextTick();

      expect(config.band_width).toBe(4);
      expect(typeof config.band_width).toBe("number");
      expect("threshold_min" in config).toBe(false);
    });

    it("query_mode is mirrored to props.config (egress, not into-form mirror)", async () => {
      const { wrapper: w, config } = mountReturning();
      wrapper = w;
      await flushPromises();
      const form = getForm(wrapper);

      form.setFieldValue("query_mode", "custom_sql");
      await flushPromises();
      await nextTick();

      expect(config.query_mode).toBe("custom_sql");
    });
  });

  // jsdom lays nothing out, so the sliding pill never measures; data-state is the assertable selection.
  describe("sensitivity — tier toggle + level input on band_width", () => {
    it("offers Auto, then maps Conservative, Balanced and Aggressive to 4, 3 and 2.5", async () => {
      wrapper = mountConfig();
      await flushPromises();
      await openSensitivity(wrapper);

      expect(
        SENSITIVITY_TIERS.map((value) =>
          wrapper.find(`[data-test="anomaly-sensitivity-tier-${value}"]`).text(),
        ),
      ).toEqual([
        i18n.global.t("alerts.anomaly.sensitivityAuto"),
        i18n.global.t("alerts.anomaly.sensitivityConservative"),
        i18n.global.t("alerts.anomaly.sensitivityBalanced"),
        i18n.global.t("alerts.anomaly.sensitivityAggressive"),
      ]);
    });

    it("a new config defaults to Auto, with no band width", async () => {
      wrapper = mountConfig();
      await flushPromises();
      await openSensitivity(wrapper);

      expect(getForm(wrapper).state.values.band_width).toBeNull();
      expect(tierStates(wrapper)).toEqual(["on", "off", "off", "off"]);
      expect(sensitivityHintText(wrapper)).toBe(i18n.global.t("alerts.anomaly.autoUntrainedHelp"));
    });

    it.each([
      [{}, "Available after training", "Auto level"],
      [
        { status: "training", current_model_version: 0 },
        "Learning from your history…",
        "Auto level",
      ],
      [{ status: "failed", current_model_version: 0 }, "Unavailable", "Auto level"],
      [
        { status: "ready", is_trained: true, current_model_version: 1, band_k: 4.2345 },
        "4.23σ",
        "Current level",
      ],
      [
        { status: "training", is_trained: true, current_model_version: 1, band_k: 4.2345 },
        "4.23σ",
        "Last trained level",
      ],
      [
        { status: "failed", is_trained: true, current_model_version: 1, band_k: 4.2345 },
        "4.23σ",
        "Last trained level",
      ],
      [{ band_k: 4.2345 }, "4.23σ", "Last trained level"],
      [{ status: "waiting", band_k: 4.2345 }, "Available after training", "Auto level"],
      [
        { status: "ready", is_trained: false, current_model_version: 0, band_k: 4.2345 },
        "Available after training",
        "Auto level",
      ],
    ])("renders an honest Auto lifecycle readout for %j", async (model, value, label) => {
      wrapper = mountConfig({ band_width: null, ...model });
      await flushPromises();
      await openSensitivity(wrapper);
      expect(wrapper.find('[data-test="anomaly-sensitivity-tier-auto"]').text()).toBe("Auto");
      expect(wrapper.find('[data-test="anomaly-sensitivity-auto-level"]').text()).toBe(
        `${label}${value}`,
      );
      expect(levelInput(wrapper).exists()).toBe(false);
      expect(getForm(wrapper).state.values.band_width).toBeNull();
    });

    it("suppresses an active learned value after a query edit and restores it on reverting", async () => {
      wrapper = mountConfig({
        status: "ready",
        is_trained: true,
        current_model_version: 1,
        band_k: 4.23,
      });
      await flushPromises();
      await openSensitivity(wrapper);
      getForm(wrapper).setFieldValue("detection_function", "sum");
      await flushPromises();
      expect(wrapper.find('[data-test="anomaly-sensitivity-auto-level"]').text()).not.toContain(
        "4.23",
      );
      getForm(wrapper).setFieldValue("detection_function", "count");
      await flushPromises();
      expect(wrapper.find('[data-test="anomaly-sensitivity-auto-level"]').text()).toContain(
        "Current level4.23σ",
      );
    });

    it("preserves an unsaved manual draft when model metadata refreshes", async () => {
      const { wrapper: w, config } = mountReturning({ band_width: 4 });
      wrapper = w;
      await flushPromises();
      await levelInput(wrapper).setValue("3.5");
      await flushPromises();
      await wrapper.setProps({
        config: Object.assign(config, {
          status: "ready",
          is_trained: true,
          current_model_version: 2,
          band_k: 4.23,
        }),
      });
      await flushPromises();
      expect((levelInput(wrapper).element as HTMLInputElement).value).toBe("3.5");
      expect(wrapper.find('[data-test="anomaly-sensitivity-custom"]').text()).toBe(
        "Custom sensitivity",
      );
      expect(anomalyBandPayload(config, false).band_width).toBe(3.5);
    });

    it("clicking Auto clears an override and writes null back", async () => {
      const { wrapper: w, config } = mountReturning({ band_width: 4 });
      wrapper = w;
      await flushPromises();

      await wrapper.find('[data-test="anomaly-sensitivity-tier-auto"]').trigger("click");
      await flushPromises();
      await nextTick();

      expect(getForm(wrapper).state.values.band_width).toBeNull();
      expect((config as any).band_width).toBeNull();
      expect(tierStates(wrapper)).toEqual(["on", "off", "off", "off"]);
    });

    it("clicking a tier sets band_width and writes it back to props.config", async () => {
      const { wrapper: w, config } = mountReturning();
      wrapper = w;
      await flushPromises();
      await openSensitivity(wrapper);

      await wrapper.find('[data-test="anomaly-sensitivity-tier-2.5"]').trigger("click");
      await flushPromises();
      await nextTick();

      expect(getForm(wrapper).state.values.band_width).toBe(2.5);
      expect((config as any).band_width).toBe(2.5);
    });

    it("a non-tier level lights no tier and still states the band", async () => {
      wrapper = mountConfig({
        band_width: 3.5,
        status: "ready",
        is_trained: true,
        current_model_version: 1,
      });
      await flushPromises();

      expect(tierStates(wrapper)).toEqual(["off", "off", "off", "off"]);
      expect((levelInput(wrapper).element as HTMLInputElement).value).toBe("3.5");
      expect(sensitivityHintText(wrapper)).toBe(
        i18n.global.t("alerts.anomaly.manualSensitivityHelp"),
      );
    });

    it("an untrained config hides the model note while the typed level is out of range", async () => {
      wrapper = mountConfig({ band_width: 3 });
      await flushPromises();
      expect(sensitivityHintText(wrapper)).toBe(
        i18n.global.t("alerts.anomaly.manualModelRequired"),
      );

      await levelInput(wrapper).setValue("0.5");
      await flushPromises();

      expect(sensitivityHintText(wrapper)).toBeUndefined();
    });

    it("typing a tier value lights that tier up, as a number", async () => {
      wrapper = mountConfig({ band_width: 3.5 });
      await flushPromises();

      await levelInput(wrapper).setValue("4");
      await flushPromises();
      await nextTick();

      expect(getForm(wrapper).state.values.band_width).toBe(4);
      expect(tierStates(wrapper)).toEqual(["off", "on", "off", "off"]);
    });

    it.each([0.5, 10.5, 0, " ", "invalid", Infinity])(
      "rejects %s with the band-width range message",
      async (bad) => {
        wrapper = mountConfig({ band_width: 3 });
        await flushPromises();
        const form = getForm(wrapper);
        form.setFieldValue("band_width", bad);
        await flushPromises();

        await form.handleSubmit();
        await flushPromises();
        await nextTick();

        expect(form.state.isValid).toBe(false);
        expect(fieldError(wrapper, "band_width")).toBe(RANGE_MESSAGE);
        // Two OForm* wrappers on one field, but only the step's own message renders.
        expect(wrapper.text().split(RANGE_MESSAGE).length - 1).toBe(1);
        expect(wrapper.find('[data-test="anomaly-sensitivity-error"]').attributes("role")).toBe(
          "alert",
        );
        expect(wrapper.find('[data-test="anomaly-sensitivity-hint"]').exists()).toBe(false);
      },
    );

    it.each([1, 10, 3.25, 4.234])(
      "validates typed %s and preserves its numeric payload",
      async (ok) => {
        const { wrapper: w, config } = mountReturning({ band_width: 4 });
        wrapper = w;
        await flushPromises();
        await levelInput(wrapper).setValue(String(ok));
        await flushPromises();

        await expect((wrapper.vm as any).validate()).resolves.toBe(true);
        expect(anomalyBandPayload(config, false).band_width).toBe(ok);
        expect(typeof anomalyBandPayload(config, false).band_width).toBe("number");
      },
    );

    it.each(["0.5", "10.5", ""])(
      "blocks a typed %j draft through app validation and keeps manual mode",
      async (draft) => {
        wrapper = mountConfig({ band_width: 4 });
        await flushPromises();
        await levelInput(wrapper).setValue(draft);
        await flushPromises();

        await expect((wrapper.vm as any).validate()).resolves.toBe(false);
        expect(tierStates(wrapper)).toEqual(["off", "off", "off", "off"]);
        expect(wrapper.find('[data-test="anomaly-sensitivity-auto-level"]').exists()).toBe(false);
        expect(wrapper.find('[data-test="anomaly-sensitivity-error"]').text()).toBe(RANGE_MESSAGE);
      },
    );

    // Saving must never pin k: both an Auto create and an untouched Auto edit send null.
    it.each([
      ["a new alert left on Auto", {}],
      [
        "an untouched edit of an Auto alert",
        { band_width: anomalyBandWidthPrefill({ band_width: null, band_k: 3.4 }), band_k: 3.4 },
      ],
    ])("%s saves band_width null", async (_label, stored) => {
      const { wrapper: w, config } = mountReturning({ ...defaultAnomalyConfig(), ...stored });
      wrapper = w;
      await flushPromises();

      await expect((wrapper.vm as any).validate()).resolves.toBe(true);
      await flushPromises();
      expect(anomalyBandPayload(config, false).band_width).toBeNull();
    });

    it("clearing the level preserves the manual draft and blocks saving", async () => {
      const { wrapper: w, config } = mountReturning({ band_width: 4 });
      wrapper = w;
      await flushPromises();

      await levelInput(wrapper).setValue("");
      await flushPromises();
      await nextTick();

      expect((config as any).band_width).toBe("");
      expect(tierStates(wrapper)).toEqual(["off", "off", "off", "off"]);
      await expect((wrapper.vm as any).validate()).resolves.toBe(false);
      const input = levelInput(wrapper);
      expect(input.attributes("aria-invalid")).toBe("true");
      expect(wrapper.find(`#${input.attributes("aria-describedby")}`).text()).toBe(RANGE_MESSAGE);
    });

    it("never writes the percentile threshold, which the server still keeps", async () => {
      const { wrapper: w, config } = mountReturning({ threshold: 97 });
      wrapper = w;
      await flushPromises();
      await openSensitivity(wrapper);

      await wrapper.find('[data-test="anomaly-sensitivity-tier-4"]').trigger("click");
      await flushPromises();
      await nextTick();

      expect(config.threshold).toBe(97);
      expect(getForm(wrapper).state.values).not.toHaveProperty("threshold");
    });

    it("tier labels re-resolve when the locale changes", async () => {
      wrapper = mountConfig();
      await flushPromises();
      await openSensitivity(wrapper);
      const before = wrapper.find('[data-test="anomaly-sensitivity-tier-4"]').text();

      const previous = i18n.global.locale.value;
      try {
        i18n.global.locale.value = "de-DE";
        await nextTick();
        expect(wrapper.find('[data-test="anomaly-sensitivity-tier-4"]').text()).toBe(
          i18n.global.t("alerts.anomaly.sensitivityConservative"),
        );
      } finally {
        i18n.global.locale.value = previous;
        await nextTick();
      }

      expect(wrapper.find('[data-test="anomaly-sensitivity-tier-4"]').text()).toBe(before);
    });
  });

  // Wire contract: `alert_budget_per_day` set = budget mode, which the server rejects band_width beside.
  describe("sensitivity — budget mode", () => {
    it("a config with no budget renders the band controls only", async () => {
      wrapper = mountConfig({ band_width: 3 });
      await flushPromises();

      expect(wrapper.find('[data-test="anomaly-sensitivity-level"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="anomaly-budget-count"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="anomaly-budget-tiers"]').exists()).toBe(false);
    });

    it("a stored budget replaces the band control with the budget control", async () => {
      wrapper = mountConfig({ alert_budget_per_day: 2 });
      await flushPromises();

      expect(wrapper.find('[data-test="anomaly-budget-count"] input').exists()).toBe(true);
      expect(wrapper.find('[data-test="anomaly-sensitivity-level"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="anomaly-sensitivity-tier-3"]').exists()).toBe(false);
      expect(
        (wrapper.find('[data-test="anomaly-budget-count"] input').element as HTMLInputElement)
          .value,
      ).toBe("2");
    });

    it("a sub-daily budget is surfaced as alerts per week", async () => {
      wrapper = mountConfig({ alert_budget_per_day: 1 / 7 });
      await flushPromises();
      const form = getForm(wrapper);

      expect(form.state.values.budget_count).toBe(1);
      expect(form.state.values.budget_period).toBe("week");
    });

    it("the budget tiers map to 1/week, 1/day and 4/day", async () => {
      wrapper = mountConfig({ alert_budget_per_day: 2 });
      await flushPromises();
      const form = getForm(wrapper);

      await wrapper.find('[data-test="anomaly-budget-tier-1_week"]').trigger("click");
      await flushPromises();
      expect(form.state.values.budget_count).toBe(1);
      expect(form.state.values.budget_period).toBe("week");

      await wrapper.find('[data-test="anomaly-budget-tier-4_day"]').trigger("click");
      await flushPromises();
      expect(form.state.values.budget_count).toBe(4);
      expect(form.state.values.budget_period).toBe("day");
    });

    it("writes the budget back as a per-day number and touches neither threshold nor band width", async () => {
      const { wrapper: w, config } = mountReturning({
        alert_budget_per_day: 2,
        threshold: 96.4,
        band_width: null,
      });
      wrapper = w;
      await flushPromises();
      const form = getForm(wrapper);

      form.setFieldValue("budget_count", 3);
      form.setFieldValue("budget_period", "week");
      await flushPromises();
      await nextTick();

      expect(config.alert_budget_per_day).toBeCloseTo(3 / 7, 10);
      expect(config.threshold).toBe(96.4);
      expect((config as any).band_width).toBeNull();
    });

    // The reverse switch (band -> budget) already worked; this pins the direction
    // that silently kept the stale budget and blanked the band width on reopen.
    it("switching sensitivity_mode to band clears the stored budget", async () => {
      const { wrapper: w, config } = mountReturning({ alert_budget_per_day: 2 });
      wrapper = w;
      await flushPromises();
      const form = getForm(wrapper);

      form.setFieldValue("sensitivity_mode", "band");
      form.setFieldValue("band_width", 5);
      await flushPromises();
      await nextTick();

      expect((config as any).band_width).toBe(5);
      expect(config.alert_budget_per_day).toBeUndefined();
    });

    it("an invalid count blocks submit and does not clobber the stored budget", async () => {
      const { wrapper: w, config } = mountReturning({ alert_budget_per_day: 2 });
      wrapper = w;
      await flushPromises();
      const form = getForm(wrapper);

      form.setFieldValue("budget_count", 0);
      await flushPromises();
      await form.handleSubmit();
      await nextTick();

      expect(form.state.isValid).toBe(false);
      expect(fieldError(wrapper, "budget_count")).toBe("Enter a number greater than 0");
      // Writing undefined here would silently flip the config to band mode.
      expect(config.alert_budget_per_day).toBe(2);
    });

    it("a budget-mode submit is not judged on the hidden band width", async () => {
      wrapper = mountConfig({ alert_budget_per_day: 1, band_width: null });
      await flushPromises();
      const form = getForm(wrapper);

      await form.handleSubmit();
      await nextTick();

      expect(form.state.isValid).toBe(true);
    });

    it("budget-mode hint states the ceiling, never a ranking or a promise of importance", async () => {
      wrapper = mountConfig({ alert_budget_per_day: 2 });
      await flushPromises();

      const hint = sensitivityHintText(wrapper);
      expect(hint).toBeDefined();
      expect(hint).toContain("2");
      expect(hint).toContain("per day");
      for (const claim of ["most important", "most unusual", "highest", "top", "rank"]) {
        expect(hint!.toLowerCase()).not.toContain(claim);
      }
    });

    it("switching the period to week switches the hint", async () => {
      wrapper = mountConfig({ alert_budget_per_day: 2 });
      await flushPromises();
      getForm(wrapper).setFieldValue("budget_period", "week");
      await flushPromises();
      await nextTick();

      expect(sensitivityHintText(wrapper)).toContain("per week");
    });
  });

  describe("training window — days suffix and one hint line", () => {
    const floorHint = (w: VueWrapper) => w.find('[data-test="anomaly-training-window-floor-hint"]');

    it.each([
      [7, 21],
      [28, 28],
    ])("%s days says training reads the last %s days", async (days, reads) => {
      wrapper = mountConfig({ training_window_days: days });
      await flushPromises();
      expect(floorHint(wrapper).text()).toBe(
        i18n.global.t("alerts.form.anomaly.trainingReads", { days: reads }),
      );
    });

    it("names days beside the number and keeps the grouping out of the form", async () => {
      wrapper = mountConfig();
      await flushPromises();
      const row = wrapper.find('[data-test="anomaly-training-window-row"]');
      expect(row.text()).toContain(i18n.global.t("alerts.form.units.days"));
      expect(wrapper.text()).not.toContain(
        i18n.global.t("alerts.anomaly.bandGroupingWeekendHourIfData"),
      );
    });

    it("defaults a new config to 28 days", () => {
      expect(anomalyDetectionConfigDefaults(undefined).training_window_days).toBe(28);
    });
  });

  describe("Measure and Learn from sentences — each part writes its saved field", () => {
    it.each([
      ["anomaly-measure-row", "anomaly-detection-function", "detection_function", "sum"],
      [
        "anomaly-measure-row",
        "anomaly-detection-function-field",
        "detection_function_field",
        "took",
      ],
      ["anomaly-measure-row", "anomaly-histogram-interval-value", "histogram_interval_value", 15],
      ["anomaly-measure-row", "anomaly-histogram-interval-unit", "histogram_interval_unit", "h"],
      ["anomaly-training-window-row", "anomaly-training-window", "training_window_days", 14],
    ])("%s: %s writes %s", async (row, part, field, value) => {
      const { wrapper: w, config } = mountReturning({ detection_function: "avg" });
      wrapper = w;
      await flushPromises();
      const control = wrapper.find(`[data-test="${row}"] [data-test="${part}"]`);

      if (typeof value === "number") await control.find("input").setValue(String(value));
      else control.findComponent(OSelect).vm.$emit("update:modelValue", value);
      await flushPromises();

      expect((config as Record<string, unknown>)[field]).toBe(value);
    });
  });

  describe("sensitivity — the removed slider and the relocated chart", () => {
    it("no longer declares a threshold_range form field or renders the slider", async () => {
      wrapper = mountConfig();
      await flushPromises();

      expect(getForm(wrapper).state.values).not.toHaveProperty("threshold_range");
      expect(wrapper.find('[data-test="anomaly-threshold-range"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="anomaly-threshold-range-label"]').exists()).toBe(false);
    });

    it("shows no data-preview chart and drops the score-range framing", async () => {
      wrapper = mountConfig();
      await flushPromises();

      expect(wrapper.find('[data-test="anomaly-data-preview-load-btn"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="anomaly-data-preview-empty"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain("Anomaly Score Range");
    });

    // "Auto (trained k = 6)" plus three presets cannot fit a 390px row, so narrow screens get a menu.
    it("collapses the tier group to a dropdown on narrow screens", async () => {
      wrapper = mountConfig();
      await flushPromises();
      await openSensitivity(wrapper);
      const group = wrapper
        .findAllComponents(OToggleGroup)
        .find((c) => c.vm.$attrs["data-test"] === "anomaly-sensitivity-tier");
      expect(group?.props("mobileDropdown")).toBe(true);
    });

    it("gives the tier group an accessible name", async () => {
      wrapper = mountConfig();
      await flushPromises();
      await openSensitivity(wrapper);

      // The row's "Sensitivity" text is a plain div bound to neither control,
      // so aria-label is the group's only accessible name.
      const group = wrapper.find('[data-test="anomaly-sensitivity-tier"]');
      expect(group.exists()).toBe(true);
      expect(group.attributes("aria-label")).toBe("Sensitivity");
    });

    it("names the time-unit selects after their row so they are distinguishable", async () => {
      wrapper = mountConfig({ filters: [{ field: "level", operator: "=", value: "error" }] });
      await flushPromises();
      const label = (testId: string) =>
        wrapper.find(`[data-test="${testId}"]`).find("[aria-label]").attributes("aria-label");

      const units = [
        label("anomaly-histogram-interval-unit"),
        label("anomaly-schedule-interval-unit"),
        label("anomaly-detection-window-unit"),
      ];
      expect(units).toEqual(["Bucket size unit", "Check every unit", "Look back over unit"]);
      expect(new Set(units).size).toBe(units.length);

      expect(label("anomaly-detection-function")).toBe("Measure");
      expect(label("anomaly-histogram-interval-value")).toBe("Bucket size");
      expect(label("anomaly-schedule-interval-value")).toBe("Check every");
      expect(label("anomaly-detection-window-value")).toBe("Look back over");
      expect(label("anomaly-training-window")).toBe("Learn from");
    });

    it("names the custom-SQL detection resolution unit after its row", async () => {
      wrapper = mountConfig({ query_mode: "custom_sql" });
      await flushPromises();
      expect(
        wrapper
          .find('[data-test="anomaly-histogram-interval-unit"]')
          .find("[aria-label]")
          .attributes("aria-label"),
      ).toBe("Bucket size unit");
    });

    it("exposes no mark-line or series-max machinery", async () => {
      wrapper = mountConfig();
      await flushPromises();

      // Only symbols actually exposed today are asserted — `updateMarkLines` was
      // never in the setup() return, so asserting it would pass either way.
      expect((wrapper.vm as any).onSeriesDataUpdate).toBeUndefined();
      expect((wrapper.vm as any).previewHasData).toBeUndefined();
    });
  });

  // Rows the user does not touch must be written back exactly as loaded.
  describe("filters[] — shared filter builder", () => {
    const saved = [
      { field: "alpha", operator: "=", value: "1" },
      { field: "beta", operator: "IN", value: "'a', 'b'" },
      { field: "gamma", operator: "Is Not Null", value: "" },
    ];

    it("reads the rows as one sentence until Change opens the builder", async () => {
      wrapper = mountConfig({ filters: saved.map((f) => ({ ...f })) });
      await flushPromises();
      const sentence = wrapper.find('[data-test="add-alert-filter-sentence"]');
      expect(sentence.findAll('[data-test^="add-alert-filter-sentence-condition-"]')).toHaveLength(
        3,
      );
      expect(wrapper.findComponent({ name: "FilterBuilder" }).exists()).toBe(false);
      await openFilters(wrapper);
      expect(wrapper.find('[data-test="add-alert-filter-sentence"]').exists()).toBe(false);
      expect(renderedFilterFields(wrapper)).toEqual(["alpha", "beta", "gamma"]);
    });

    it("Remove on the sentence clears every row", async () => {
      const { wrapper: w, config } = mountReturning({ filters: saved.map((f) => ({ ...f })) });
      wrapper = w;
      await flushPromises();
      await wrapper.find('[data-test="add-alert-filter-sentence-remove"]').trigger("click");
      await flushPromises();
      expect(config.filters).toEqual([]);
    });

    it("draws one chip per saved row, in order", async () => {
      wrapper = mountConfig({ filters: saved.map((f) => ({ ...f })) });
      await flushPromises();
      await openFilters(wrapper);
      const builder = wrapper.findComponent({ name: "FilterBuilder" });
      expect(builder.props("profile")).toBe("anomaly");
      expect(renderedFilterFields(wrapper)).toEqual(["alpha", "beta", "gamma"]);
    });

    it("removing the middle chip keeps the other rows byte-identical in the form and the config", async () => {
      const { wrapper: w, config } = mountReturning({ filters: saved.map((f) => ({ ...f })) });
      wrapper = w;
      await flushPromises();
      await openFilters(wrapper);

      await wrapper.find('[data-test="anomaly-filter-builder-chip-beta-remove"]').trigger("click");
      await flushPromises();
      await nextTick();

      expect(getForm(wrapper).state.values.filters).toEqual([saved[0], saved[2]]);
      expect(config.filters).toEqual([saved[0], saved[2]]);
      expect(renderedFilterFields(wrapper)).toEqual(["alpha", "gamma"]);
    });

    it("writes a builder edit back in the flat row format", async () => {
      wrapper = mountConfig({ filters: [] });
      await flushPromises();
      await openFilters(wrapper);
      wrapper
        .findComponent({ name: "FilterBuilder" })
        .vm.$emit("update:modelValue", [{ field: "level", operator: "<>", value: "debug" }]);
      await nextTick();
      expect(getForm(wrapper).state.values.filters).toEqual([
        { field: "level", operator: "<>", value: "debug" },
      ]);
    });
  });

  // =========================================================================
  // Exposed validate() — the surface the parent (useAlertForm) still calls to
  // gate Next/Save. Driven by form.handleSubmit() (flips submissionAttempts),
  // NEVER TanStack formRef.validate().
  // =========================================================================
  describe("exposed validate() — parent hand-off surface", () => {
    it("returns false for an invalid form and flips the submission gate", async () => {
      wrapper = mountConfig({ detection_function: "" });
      await flushPromises();

      expect((wrapper.vm as any).showSqlErrors).toBe(false);
      const ok = await (wrapper.vm as any).validate();
      await nextTick();

      expect(ok).toBe(false);
      expect((wrapper.vm as any).showSqlErrors).toBe(true); // submissionAttempts > 0
    });

    it("returns true for a valid form", async () => {
      wrapper = mountConfig();
      await flushPromises();

      const ok = await (wrapper.vm as any).validate();
      expect(ok).toBe(true);
    });
  });

  // =========================================================================
  // Editor autocomplete wiring. Both halves shipped broken: loadStreamFields
  // cleared the field keywords on failure but never SET them on success, and
  // the stream context the value resolver keys on was never populated at all.
  // Neither was visible from the outside — the editor still opened, just with
  // nothing stream-specific in it.
  // =========================================================================
  describe("SQL editor autocomplete", () => {
    it("feeds the selected stream's fields to the editor", async () => {
      (streamService.schema as any).mockResolvedValueOnce({
        data: {
          schema: [
            { name: "level", type: "Utf8" },
            { name: "code", type: "Int64" },
          ],
        },
      });
      wrapper = mountConfig();
      await flushPromises();

      const labels = ((wrapper.vm as any).effectiveKeywords ?? []).map((k: any) => k.label);
      expect(labels).toContain("level");
      expect(labels).toContain("code");
    });

    it("resolves field values under the selected stream's key", async () => {
      wrapper = mountConfig({ stream_name: "my_stream", stream_type: "logs" });
      await flushPromises();

      const values = await (wrapper.vm as any).resolveFieldValues("level");

      expect(getFieldValuesForSuggestion).toHaveBeenCalledWith(
        {
          org: store.state.selectedOrganization.identifier,
          streamType: "logs",
          streamName: "my_stream",
        },
        "level",
      );
      expect(values).toEqual(["ERROR", "INFO"]);
    });
  });

  // §4.3/§4.6: floor = Check Every + one Detection Resolution, computed locally — no settle margin.
  describe("look back window floor (schedule + histogram)", () => {
    const submitted = async (
      overrides: Record<string, unknown>,
      extraProps: Record<string, unknown> = {},
    ): Promise<VueWrapper> => {
      const w = mountConfig(overrides, extraProps);
      await flushPromises();
      await getForm(w).handleSubmit();
      await nextTick();
      return w;
    };

    it("is Check Every plus one Detection Resolution", () => {
      expect(lookBackWindowFloorSeconds(1, "h", 5, "m")).toBe(3900);
      expect(lookBackWindowFloorSeconds(5, "m", 5, "m")).toBe(600);
      expect(lookBackWindowFloorSeconds(90, "s", 30, "s")).toBe(120);
      expect(lookBackWindowFloorSeconds(1, "d", 1, "h")).toBe(90000);
    });

    it("is absent when either governing value is not a positive s/m/h/d interval", () => {
      expect(lookBackWindowFloorSeconds(0, "m", 5, "m")).toBeNull();
      expect(lookBackWindowFloorSeconds(5, "x", 5, "m")).toBeNull();
      expect(lookBackWindowFloorSeconds(5, "m", Number.NaN, "m")).toBeNull();
    });

    it("rejects the live broken shape: 5m window on a 5m schedule and 5m buckets", async () => {
      wrapper = await submitted({
        schedule_interval_value: 5,
        schedule_interval_unit: "m",
        histogram_interval_value: 5,
        histogram_interval_unit: "m",
        detection_window_value: 5,
        detection_window_unit: "m",
      });

      expect(fieldError(wrapper, "detection_window_value")).toContain("10m");
      expect(getForm(wrapper).state.isValid).toBe(false);
    });

    it("refuses a schedule under one minute and accepts one minute", async () => {
      const shape = {
        schedule_interval_unit: "s",
        histogram_interval_value: 1,
        histogram_interval_unit: "s",
        detection_window_value: 1,
        detection_window_unit: "h",
      };
      wrapper = await submitted({ ...shape, schedule_interval_value: 59 });
      expect(fieldError(wrapper, "schedule_interval_value")).toContain("1m");
      expect(getForm(wrapper).state.isValid).toBe(false);
      wrapper.unmount();

      wrapper = await submitted({ ...shape, schedule_interval_value: 60 });
      expect(fieldError(wrapper, "schedule_interval_value")).toBeUndefined();
    });

    it("refuses a window over the server's 100,000 bucket limit and names the longest one", async () => {
      wrapper = await submitted({
        schedule_interval_value: 1,
        schedule_interval_unit: "m",
        histogram_interval_value: 1,
        histogram_interval_unit: "s",
        detection_window_value: 365,
        detection_window_unit: "d",
      });

      expect(fieldError(wrapper, "detection_window_value")).toContain("1d 3h 46m 40s");
      expect(getForm(wrapper).state.isValid).toBe(false);
    });

    it("accepts a window at exactly the bucket limit", async () => {
      wrapper = await submitted({
        schedule_interval_value: 1,
        schedule_interval_unit: "m",
        histogram_interval_value: 1,
        histogram_interval_unit: "s",
        detection_window_value: 100000,
        detection_window_unit: "s",
      });

      expect(fieldError(wrapper, "detection_window_value")).toBeUndefined();
    });

    it("accepts exactly the floor and refuses one bucket under it", async () => {
      const shape = {
        schedule_interval_value: 5,
        schedule_interval_unit: "m",
        histogram_interval_value: 5,
        histogram_interval_unit: "m",
        detection_window_unit: "m",
      };
      wrapper = await submitted({ ...shape, detection_window_value: 10 });
      expect(fieldError(wrapper, "detection_window_value")).toBeUndefined();
      wrapper.unmount();

      wrapper = await submitted({ ...shape, detection_window_value: 9 });
      expect(fieldError(wrapper, "detection_window_value")).toBeDefined();
    });

    it("states the minimum and the recommendation at the field in one line", async () => {
      wrapper = mountConfig();
      await flushPromises();

      const hint = wrapper.find('[data-test="anomaly-detection-window-hint"]');
      expect(hint.exists()).toBe(true);
      expect(hint.text()).toContain("1 hour 5 minutes");
      // Twice the floor plus the 10-minute absence allowance.
      expect(hint.text()).toContain("2 hours 20 minutes");
    });
  });

  // D4/N11: suppression by value vs the fetched triple, never touched-flags; bytes are pinned in the payload spec.
  describe("client grandfathering of legacy rows (D4/N11/N12)", () => {
    // A stored below-floor row: window 10m against a 1h schedule + 5m buckets (floor 1h 5m).
    const storedBelowFloor = () => ({
      histogram: { raw: "5m", value: 5, unit: "m", parsed: true },
      schedule: { raw: "1h", value: 1, unit: "h", parsed: true },
      window: { raw: 600, value: 10, unit: "m", parsed: true },
    });
    // The form state the stored triple seeds (schedule 1h is the mount default).
    const matchingConfig = {
      histogram_interval_value: 5,
      histogram_interval_unit: "m",
      detection_window_value: 10,
      detection_window_unit: "m",
    };

    const mountStored = async (stored: Record<string, unknown>) => {
      const w = mountConfig(matchingConfig, { storedIntervals: stored });
      await flushPromises();
      return w;
    };

    it("tells the editor which changes retrain, only on the edit screen", async () => {
      wrapper = await mountStored(storedBelowFloor());
      expect(wrapper.find('[data-test="anomaly-retrain-note"]').text()).toContain(
        "retrains this detector",
      );
      wrapper.unmount();
      wrapper = mountConfig(matchingConfig);
      await flushPromises();
      expect(wrapper.find('[data-test="anomaly-retrain-note"]').exists()).toBe(false);
    });

    it("a schedule-only edit leaves an over-limit row editable", async () => {
      wrapper = mountConfig(
        {
          schedule_interval_value: 1,
          schedule_interval_unit: "m",
          histogram_interval_value: 1,
          histogram_interval_unit: "s",
          detection_window_value: 365,
          detection_window_unit: "d",
        },
        {
          storedIntervals: {
            histogram: { raw: "1s", value: 1, unit: "s", parsed: true },
            schedule: { raw: "1m", value: 1, unit: "m", parsed: true },
            window: { raw: 31536000, value: 365, unit: "d", parsed: true },
          },
        },
      );
      await flushPromises();
      getForm(wrapper).setFieldValue("schedule_interval_value", 2);
      await getForm(wrapper).handleSubmit();
      await flushPromises();

      expect(fieldError(wrapper, "detection_window_value")).toBeUndefined();
    });

    it("an untouched below-floor triple passes: a description-only edit saves", async () => {
      wrapper = await mountStored(storedBelowFloor());
      await getForm(wrapper).handleSubmit();
      await nextTick();

      expect(fieldError(wrapper, "detection_window_value")).toBeUndefined();
      expect(getForm(wrapper).state.isValid).toBe(true);
    });

    it("a below-floor window EDIT is rejected", async () => {
      wrapper = await mountStored(storedBelowFloor());
      getForm(wrapper).setFieldValue("detection_window_value", 20);
      await getForm(wrapper).handleSubmit();
      await nextTick();

      expect(fieldError(wrapper, "detection_window_value")).toContain("1h 5m");
    });

    it("edit-and-revert is clean again (value comparison, not touched-flags)", async () => {
      wrapper = await mountStored(storedBelowFloor());
      const form = getForm(wrapper);
      form.setFieldValue("detection_window_value", 20);
      await form.handleSubmit();
      await nextTick();
      expect(fieldError(wrapper, "detection_window_value")).toBeDefined();

      form.setFieldValue("detection_window_value", 10);
      await form.handleSubmit();
      await nextTick();
      expect(fieldError(wrapper, "detection_window_value")).toBeUndefined();
      expect(form.state.isValid).toBe(true);
    });

    it("unparsable stored values: no floor, no warning -- but W>0 still enforced (N12)", async () => {
      const stored = storedBelowFloor();
      stored.schedule = { raw: "1x", value: 1, unit: "h", parsed: false };
      wrapper = await mountStored(stored);
      const form = getForm(wrapper);

      // The window edit cannot be floored against an unparsable schedule.
      form.setFieldValue("detection_window_value", 6);
      await form.handleSubmit();
      await nextTick();
      expect(fieldError(wrapper, "detection_window_value")).toBeUndefined();
      expect(wrapper.find('[data-test="anomaly-detection-window-legacy-warning"]').exists()).toBe(
        false,
      );

      // N12: tolerance never waives W > 0.
      form.setFieldValue("detection_window_value", 0);
      await form.handleSubmit();
      await nextTick();
      expect(fieldError(wrapper, "detection_window_value")).toBe("Field is required!");
    });

    it("warns on a grandfathered below-floor row, stating the correctly parsed minimum", async () => {
      wrapper = await mountStored(storedBelowFloor());

      const warning = wrapper.find('[data-test="anomaly-detection-window-legacy-warning"]');
      expect(warning.exists()).toBe(true);
      expect(warning.text()).toContain("1 hour 5 minutes");
    });

    it("clears the legacy warning once the triple is edited", async () => {
      wrapper = await mountStored(storedBelowFloor());
      getForm(wrapper).setFieldValue("detection_window_value", 70);
      await nextTick();

      expect(wrapper.find('[data-test="anomaly-detection-window-legacy-warning"]').exists()).toBe(
        false,
      );
    });
  });

  describe("custom_sql follows the stream (o2-enterprise#3579 item 1)", () => {
    const streamWarning = () => wrapper.find('[data-test="anomaly-custom-sql-stream-warning"]');
    const mountReactive = async (overrides: Record<string, unknown>) => {
      const config = reactive(buildConfig(overrides));
      wrapper = mount(AnomalyDetectionConfig, { ...mountOptions, props: { config } });
      await flushPromises();
      return config;
    };

    it("recognises only the untouched default for the current interval", () => {
      const sql = buildAnomalyDefaultSql("a", 5, "m");
      expect(isAnomalyDefaultSql(sql, 5, "m")).toBe(true);
      expect(isAnomalyDefaultSql(sql, 10, "m")).toBe(false);
      expect(isAnomalyDefaultSql(sql.replace("count(*)", "max(latency)"), 5, "m")).toBe(false);
      expect(isAnomalyDefaultSql("", 5, "m")).toBe(false);
    });

    it("matches the stream only as a whole name", () => {
      expect(anomalySqlReadsStream('SELECT 1 FROM "app-logs"', "app-logs")).toBe(true);
      expect(anomalySqlReadsStream("SELECT 1 FROM app_logs WHERE x=1", "app_logs")).toBe(true);
      expect(anomalySqlReadsStream('SELECT 1 FROM "app_logs_v2"', "app_logs")).toBe(false);
      expect(anomalySqlReadsStream('SELECT 1 FROM "app-logs-old"', "app-logs")).toBe(false);
    });

    it("regenerates the untouched default when the stream changes", async () => {
      const config = await mountReactive({ query_mode: "custom_sql", stream_name: "a" });
      expect(getForm(wrapper).state.values.custom_sql).toBe(buildAnomalyDefaultSql("a", 5, "m"));

      config.stream_name = "b";
      await flushPromises();

      expect(getForm(wrapper).state.values.custom_sql).toBe(buildAnomalyDefaultSql("b", 5, "m"));
      expect(streamWarning().exists()).toBe(false);
    });

    it("regenerates the default after a resolution edit too", async () => {
      const config = await mountReactive({ query_mode: "custom_sql", stream_name: "a" });
      getForm(wrapper).setFieldValue("histogram_interval_value", 10);
      await flushPromises();

      config.stream_name = "b";
      await flushPromises();

      expect(getForm(wrapper).state.values.custom_sql).toBe(buildAnomalyDefaultSql("b", 10, "m"));
    });

    it("regenerates a default left over from filters mode on the switch back", async () => {
      const config = await mountReactive({ query_mode: "custom_sql", stream_name: "a" });
      getForm(wrapper).setFieldValue("query_mode", "filters");
      await flushPromises();
      config.stream_name = "b";
      await flushPromises();
      getForm(wrapper).setFieldValue("query_mode", "custom_sql");
      await flushPromises();

      expect(getForm(wrapper).state.values.custom_sql).toBe(buildAnomalyDefaultSql("b", 5, "m"));
    });

    it("carries the builder's measure and filters to the SQL tab, and follows the stream", async () => {
      const config = await mountReactive({
        stream_name: "a",
        detection_function: "avg",
        detection_function_field: "latency",
        filters: [{ field: "level", operator: "=", value: "error" }],
      });
      getForm(wrapper).setFieldValue("query_mode", "custom_sql");
      await flushPromises();
      const seeded = getForm(wrapper).state.values.custom_sql;
      expect(seeded).toContain("avg(latency) AS value");
      expect(seeded).toContain("FROM \"a\"\nWHERE\n  level = 'error'\nGROUP BY");

      getForm(wrapper).setFieldValue("histogram_interval_value", 10);
      await flushPromises();
      config.stream_name = "b";
      await flushPromises();

      expect(getForm(wrapper).state.values.custom_sql).toBe(
        seeded.replace("'5m'", "'10m'").replace('"a"', '"b"'),
      );
      expect(streamWarning().exists()).toBe(false);
    });

    it("seeds a runnable count while the measure still has no field", async () => {
      await mountReactive({ stream_name: "a", detection_function: "avg" });
      getForm(wrapper).setFieldValue("query_mode", "custom_sql");
      await flushPromises();
      expect(getForm(wrapper).state.values.custom_sql).toBe(buildAnomalyDefaultSql("a", 5, "m"));
    });

    it("opens a saved default query as it was saved, whatever function the row declares", async () => {
      const saved = buildAnomalyDefaultSql("a", 5, "m");
      const config = await mountReactive({
        query_mode: "custom_sql",
        stream_name: "a",
        custom_sql: saved,
        detection_function: "avg",
        detection_function_field: "value",
        filters: [{ field: "level", operator: "=", value: "error" }],
      });
      expect(getForm(wrapper).state.values.custom_sql).toBe(saved);
      expect(config.custom_sql).toBe(saved);
    });

    it("keeps an edited query and warns without blocking the save", async () => {
      const edited = buildAnomalyDefaultSql("a", 5, "m").replace("count(*)", "max(latency)");
      const config = await mountReactive({
        query_mode: "custom_sql",
        stream_name: "a",
        custom_sql: edited,
      });
      expect(streamWarning().exists()).toBe(false);

      config.stream_name = "b";
      await flushPromises();

      expect(getForm(wrapper).state.values.custom_sql).toBe(edited);
      expect(streamWarning().text()).toContain("b");
      await getForm(wrapper).handleSubmit();
      await nextTick();
      expect(getForm(wrapper).state.isValid).toBe(true);
    });
  });

  describe("stream fields", () => {
    const answer = (name: string) => ({ data: { schema: [{ name, type: "Utf8" }] } });

    it("ignores a slow answer for a stream that is no longer picked", async () => {
      let answerOld!: (value: unknown) => void;
      (streamService.schema as any)
        .mockReturnValueOnce(new Promise((resolve) => (answerOld = resolve)))
        .mockResolvedValueOnce(answer("new_field"));
      const config = reactive(buildConfig({ stream_name: "slow_old" }));
      wrapper = mount(AnomalyDetectionConfig, { ...mountOptions, props: { config } });
      await flushPromises();
      config.stream_name = "fast_new";
      await flushPromises();
      expect((wrapper.vm as any).allStreamFields).toEqual(["new_field"]);

      answerOld(answer("old_field"));
      await flushPromises();
      expect((wrapper.vm as any).allStreamFields).toEqual(["new_field"]);
    });

    it("stops loading when the stream is cleared before its answer", async () => {
      (streamService.schema as any).mockReturnValueOnce(new Promise(() => {}));
      const config = reactive(buildConfig({ stream_name: "never_answers" }));
      wrapper = mount(AnomalyDetectionConfig, { ...mountOptions, props: { config } });
      await flushPromises();
      expect((wrapper.vm as any).loadingFields).toBe(true);
      config.stream_name = "";
      await flushPromises();
      expect((wrapper.vm as any).loadingFields).toBe(false);
    });
  });

  describe("schedule follows the bucket on a new alert", () => {
    const schedule = () => {
      const v = getForm(wrapper).state.values;
      return [
        `${v.schedule_interval_value}${v.schedule_interval_unit}`,
        `${v.detection_window_value}${v.detection_window_unit}`,
      ];
    };
    const mountNew = async (
      overrides: Record<string, unknown> = {},
      extraProps: Record<string, unknown> = {},
    ) => {
      wrapper = mountConfig(
        { ...defaultAnomalyConfig(), stream_name: "a", ...overrides },
        extraProps,
      );
      await flushPromises();
    };
    const setBucket = async (value: unknown, unit = "m") => {
      getForm(wrapper).setFieldValue("histogram_interval_value", value);
      getForm(wrapper).setFieldValue("histogram_interval_unit", unit);
      await flushPromises();
    };

    it("keeps the default schedule and stays valid as the bucket is retyped", async () => {
      await mountNew();
      expect(schedule()).toEqual(["5m", "30m"]);
      for (const typed of ["", "1", "10"]) await setBucket(typed);
      expect(schedule()).toEqual(["10m", "50m"]);
      await expect((wrapper.vm as any).validate()).resolves.toBe(true);
      await setBucket("1", "h");
      expect(schedule()).toEqual(["1h", "5h"]);
      await expect((wrapper.vm as any).validate()).resolves.toBe(true);
      await setBucket("5");
      expect(schedule()).toEqual(["5m", "30m"]);
    });

    it("leaves a schedule the user set alone", async () => {
      await mountNew();
      getForm(wrapper).setFieldValue("schedule_interval_value", 20);
      await setBucket(10);
      expect(schedule()).toEqual(["20m", "30m"]);
    });

    it("leaves a saved alert's schedule alone", async () => {
      const at = (value: number) => ({ raw: `${value}m`, value, unit: "m", parsed: true });
      await mountNew(
        {},
        { storedIntervals: { histogram: at(5), schedule: at(5), window: at(30) } },
      );
      await setBucket(10);
      expect(schedule()).toEqual(["5m", "30m"]);
    });

    it("leaves a config loaded later as it came", async () => {
      await mountNew();
      await wrapper.setProps({
        config: buildConfig({
          ...defaultAnomalyConfig(),
          stream_name: "a",
          histogram_interval_value: 10,
        }),
      });
      await flushPromises();
      expect(schedule()).toEqual(["5m", "30m"]);
    });
  });

  describe("interval pair rules (o2-enterprise#3579 item 3, mirrors validate_interval_pair)", () => {
    const submitted = async (
      overrides: Record<string, unknown>,
      extraProps: Record<string, unknown> = {},
    ): Promise<VueWrapper> => {
      const w = mountConfig(
        { detection_window_value: 1, detection_window_unit: "d", ...overrides },
        extraProps,
      );
      await flushPromises();
      await getForm(w).handleSubmit();
      await nextTick();
      return w;
    };

    it("rejects a resolution that does not divide the 2001-01-01 origin, on its own field", async () => {
      // 978307200 % 420 = 360
      wrapper = await submitted({
        histogram_interval_value: 7,
        schedule_interval_value: 7,
        schedule_interval_unit: "m",
      });
      expect(fieldError(wrapper, "histogram_interval_value")).toBe(
        "Detection Resolution 7m does not fit the time grid that starts on 2001-01-01: it leaves 6m over. Use a value such as 1m, 5m, 10m, 15m or 1h.",
      );
      expect(getForm(wrapper).state.isValid).toBe(false);
    });

    it.each([
      [30, "s"],
      [1, "m"],
      [5, "m"],
      [15, "m"],
      [1, "h"],
      [1, "d"],
    ])("accepts %s%s, which divides the origin", async (value, unit) => {
      wrapper = await submitted({
        histogram_interval_value: value,
        histogram_interval_unit: unit,
        schedule_interval_value: 1,
        schedule_interval_unit: "d",
        detection_window_value: 2,
      });
      expect(fieldError(wrapper, "histogram_interval_value")).toBeUndefined();
      expect(fieldError(wrapper, "schedule_interval_value")).toBeUndefined();
    });

    it("rejects a schedule shorter than the resolution, on the schedule field", async () => {
      wrapper = await submitted({
        histogram_interval_value: 10,
        schedule_interval_value: 5,
        schedule_interval_unit: "m",
      });
      expect(fieldError(wrapper, "schedule_interval_value")).toBe(
        "Check Every must not be shorter than the Detection Resolution (10m): each run would score a partial bucket.",
      );
      expect(fieldError(wrapper, "histogram_interval_value")).toBeUndefined();
    });

    it("rejects a schedule that is not a whole multiple and names the next one", async () => {
      wrapper = await submitted({
        histogram_interval_value: 10,
        schedule_interval_value: 25,
        schedule_interval_unit: "m",
      });
      expect(fieldError(wrapper, "schedule_interval_value")).toBe(
        "Check Every must be a whole multiple of the Detection Resolution (10m), such as 30m: otherwise runs split buckets and score partial data.",
      );
    });

    it("accepts an equal schedule and a whole multiple", async () => {
      wrapper = await submitted({
        histogram_interval_value: 5,
        schedule_interval_value: 5,
        schedule_interval_unit: "m",
      });
      expect(getForm(wrapper).state.isValid).toBe(true);
      wrapper.unmount();
      wrapper = await submitted({
        histogram_interval_value: 5,
        schedule_interval_value: 1,
        schedule_interval_unit: "h",
      });
      expect(getForm(wrapper).state.isValid).toBe(true);
    });

    it("shows the one-minute floor, not the multiple rule, for a sub-minute schedule", async () => {
      wrapper = await submitted({
        histogram_interval_value: 1,
        histogram_interval_unit: "m",
        schedule_interval_value: 30,
        schedule_interval_unit: "s",
      });
      expect(fieldError(wrapper, "schedule_interval_value")).toBe("Check every 1m or longer.");
    });

    it("grandfathers an untouched stored pair, as the server's update path does", async () => {
      const stored = {
        histogram: { raw: "7m", value: 7, unit: "m", parsed: true },
        schedule: { raw: "10m", value: 10, unit: "m", parsed: true },
        window: { raw: 86400, value: 1, unit: "d", parsed: true },
      };
      const pair = {
        histogram_interval_value: 7,
        schedule_interval_value: 10,
        schedule_interval_unit: "m",
      };
      wrapper = await submitted(pair, { storedIntervals: stored });
      expect(getForm(wrapper).state.isValid).toBe(true);
      wrapper.unmount();

      wrapper = await submitted(
        { ...pair, schedule_interval_value: 14 },
        { storedIntervals: stored },
      );
      expect(fieldError(wrapper, "histogram_interval_value")).toContain("7m");
    });
  });
});

describe("AnomalyDetectionConfig — section 2 in the sectioned editor (E1)", () => {
  const anomalyCtx = alertTierContext({
    isRealTime: "anomaly",
    incidentsEnabled: false,
    oncallEnabled: false,
    suppressRepeatsEnabled: false,
  });

  function mountSectioned(overrides: Record<string, unknown> = {}) {
    const config = reactive(buildConfig(overrides));
    const tiers = useAlertSettingTiers({
      available: (id) => tierAvailable(id, anomalyCtx),
      isSet: (id) => tierIsSet(id, { form: {}, anomaly: config }),
      showAll: ref(false),
    });
    const goToSection = vi.fn();
    const w = mount(AnomalyDetectionConfig, {
      global: {
        ...mountOptions.global,
        provide: {
          [ALERT_SETTING_TIERS_KEY]: tiers,
          [ALERT_FORM_CONTEXT_KEY]: {
            isEditing: computed(() => false),
            showAll: ref(false),
            goToSection,
            reveal: vi.fn(),
          },
        },
      },
      props: { config },
    });
    return { w, config, tiers, goToSection };
  }

  it("shows Sensitivity as Auto with Change, and no tier or level until Change", async () => {
    const { w } = mountSectioned();
    await flushPromises();
    const row = w.find('[data-test="anomaly-sensitivity-row"]');
    expect(row.text()).toContain(i18n.global.t("alerts.form.anomaly.sensitivityAuto"));
    expect(w.find('[data-test="anomaly-sensitivity-tier"]').exists()).toBe(false);
    await openSensitivity(w);
    expect(w.find('[data-test="anomaly-sensitivity-tier"]').exists()).toBe(true);
    expect(levelInput(w).exists()).toBe(false);
    await w.find('[data-test="anomaly-sensitivity-tier-2.5"]').trigger("click");
    await flushPromises();
    expect(levelInput(w).exists()).toBe(true);
  });

  it("opens Sensitivity on load for a stored level", async () => {
    const { w } = mountSectioned({ band_width: 3.5 });
    await flushPromises();
    expect(levelInput(w).exists()).toBe(true);
  });

  it.each([
    [1, "h", "Checks every hour, so a spike can wait up to 1 hour to alert."],
    [10, "m", ""],
  ])(
    "states the schedule once: a check every %s %s notes how long a spike can wait: %j",
    async (value, unit, note) => {
      const { w } = mountSectioned({
        schedule_interval_value: value,
        schedule_interval_unit: unit,
      });
      await flushPromises();
      expect(w.find('[data-test="anomaly-schedule-line"]').exists()).toBe(false);
      const delay = w.find(
        '[data-test="anomaly-check-every-row"] [data-test="anomaly-schedule-delay-note"]',
      );
      expect(delay.exists() ? delay.text() : "").toBe(note);
    },
  );

  it("offers the Builder / SQL toggle from the start, and SQL switches to custom SQL", async () => {
    const { w, config } = mountSectioned();
    await flushPromises();
    await w.find('[data-test="anomaly-query-tab-custom_sql"]').trigger("click");
    await flushPromises();
    expect(config.query_mode).toBe("custom_sql");
  });

  it("shows how often it retrains from the start", async () => {
    const { w } = mountSectioned();
    await flushPromises();
    expect(
      w
        .find('[data-test="anomaly-retrain-every-row"] [data-test="anomaly-retrain-interval"]')
        .exists(),
    ).toBe(true);
  });
});

describe("data readiness statuses", () => {
  it.each([
    ["waiting_for_data", "waitingForData"],
    ["not_applicable", "notApplicable"],
  ])("reads %s as a data state, not a failure or a usable model", (status, state) => {
    expect(isAnomalyDataReadinessStatus(status)).toBe(true);
    const model = anomalySensitivityModel({
      status,
      is_trained: false,
      current_model_version: 7,
      band_k: 4.2,
    });
    expect(model.state).toBe(state);
    expect(model.current).toBe(false);
    expect(model.level).toBeNull();
  });

  it("offers Check now only on an enabled data state", () => {
    expect(anomalyCanCheckDataNow({ status: "not_applicable", enabled: true })).toBe(true);
    expect(anomalyCanCheckDataNow({ status: "waiting_for_data", enabled: false })).toBe(false);
    expect(anomalyCanCheckDataNow({ status: "failed", enabled: true })).toBe(false);
  });

  it.each(["failed", "waiting", "ready", "training", undefined])(
    "does not treat %s as a data state",
    (status) => {
      expect(isAnomalyDataReadinessStatus(status)).toBe(false);
    },
  );

  it.each([
    "alerts.anomaly.autoWaitingForDataHelp",
    "alerts.anomaly.autoNotApplicableHelp",
    "alerts.anomaly.checkDataNow",
    "alerts.anomaly.checkDataNowTooltip",
    "alerts.anomaly.dataReadinessReason",
    "components.badge.anomalyStatus.waitingForData",
    "components.badge.anomalyStatus.notApplicable",
    "components.badge.alertStatus.waitingForData",
    "components.badge.alertStatus.notApplicable",
  ])("has the en-US copy %s", (key) => {
    const text = key.split(".").reduce<any>((node, part) => node?.[part], enLocale);
    expect(typeof text).toBe("string");
  });
});

describe("anomalyNoticeBadgeKeys", () => {
  const enText = (key: string) =>
    key.split(".").reduce<any>((node, part) => node?.[part], enLocale);

  it.each(["window_floor", "window_skip", "retrain", "duplicate_rows"])(
    "maps %s to a label and tooltip that exist in en-US",
    (noticeClass) => {
      const keys = anomalyNoticeBadgeKeys(noticeClass);
      expect(keys).not.toBeNull();
      expect(typeof enText(keys!.labelKey)).toBe("string");
      for (const key of keys!.tooltipKeys) expect(typeof enText(key)).toBe("string");
    },
  );

  it.each([null, undefined, "", "some_future_class", "hybrid_fallback", 42])(
    "shows no badge for an unknown class (%s)",
    (noticeClass) => {
      expect(anomalyNoticeBadgeKeys(noticeClass)).toBeNull();
    },
  );
});

// Mirrors the server's window-share rules: buckets >= 1 within 24h, 0 < recover <= fire <= 100.
describe("anomalyWindowShareErrors", () => {
  const errors = (cfg: Record<string, unknown>) => anomalyWindowShareErrors(cfg);
  const clean = { buckets: null, fire: null, recover: null };

  it("accepts the defaults and blank inputs", () => {
    expect(errors({ alert_window_buckets: 1, alert_window_fire_pct: 100 })).toEqual(clean);
    expect(errors({})).toEqual(clean);
    expect(
      errors({ alert_window_buckets: "", alert_window_fire_pct: "", alert_window_recover_pct: "" }),
    ).toEqual(clean);
  });

  it("accepts 4 of 5 at 80% with recovery below 60%", () => {
    expect(
      errors({ alert_window_buckets: 5, alert_window_fire_pct: 80, alert_window_recover_pct: 60 }),
    ).toEqual(clean);
  });

  it.each([0, 2.5, -1])("rejects %s buckets", (n) => {
    expect(errors({ alert_window_buckets: n }).buckets).toBe("alerts.anomaly.windowBucketsRange");
  });

  it.each([0, -5, 100.1])("rejects a fire share of %s", (n) => {
    expect(errors({ alert_window_fire_pct: n }).fire).toBe("alerts.anomaly.windowFireCountRange");
  });

  it("rejects a window longer than 24h of buckets", () => {
    const at = (buckets: number, value: number, unit: string) =>
      errors({
        alert_window_buckets: buckets,
        histogram_interval_value: value,
        histogram_interval_unit: unit,
      }).buckets;
    expect(at(288, 5, "m")).toBeNull();
    expect(at(24, 1, "h")).toBeNull();
    expect(at(25, 1, "h")).toBe("alerts.anomaly.windowBucketsSpan");
    expect(at(289, 5, "m")).toBe("alerts.anomaly.windowBucketsSpan");
    // No fixed bucket cap: 1-minute buckets fill a day at 1440.
    expect(at(720, 1, "m")).toBeNull();
    expect(at(1440, 1, "m")).toBeNull();
    expect(at(1441, 1, "m")).toBe("alerts.anomaly.windowBucketsSpan");
    expect(at(2, 1, "d")).toBe("alerts.anomaly.windowBucketsSpan");
    // One bucket looks back nowhere, so even a 13-day resolution stays valid, as when blank.
    expect(at(1, 13, "d")).toBeNull();
    // An unparsable resolution leaves the span to the server.
    expect(at(100, 0, "x")).toBeNull();
  });

  it("rejects a recover share above fire, or of zero", () => {
    expect(errors({ alert_window_fire_pct: 50, alert_window_recover_pct: 60 }).recover).toBe(
      "alerts.anomaly.windowRecoverCountRange",
    );
    expect(errors({ alert_window_recover_pct: 0 }).recover).toBe(
      "alerts.anomaly.windowRecoverCountRange",
    );
    // A blank fire share is 100, so recover may go up to it.
    expect(errors({ alert_window_recover_pct: 100 }).recover).toBeNull();
  });
});

// The server fires at count × 100 / buckets >= fire %, so the form's counts round-trip exactly.
describe("anomalyWindowCounts", () => {
  it.each([
    [1, 1],
    [1, 3],
    [2, 3],
    [3, 7],
    [4, 5],
  ])("%s of the last %s survives the stored percent", (count, buckets) => {
    const pct = anomalyWindowPct(count, buckets);
    const cfg = { alert_window_buckets: buckets, alert_window_fire_pct: pct };
    expect(anomalyWindowCounts(cfg).fire).toBe(count);
  });

  it("reads a stored share as the count the server needs: 80% of 3 is 3, recovery below 40% is 2", () => {
    expect(
      anomalyWindowCounts({
        alert_window_buckets: 3,
        alert_window_fire_pct: 80,
        alert_window_recover_pct: 40,
      }),
    ).toEqual({ buckets: 3, fire: 3, recover: 2 });
  });
});

// Mirrors trainer.rs: it reads max(window, 21) days, trains on what the stream has, and needs 100 measures.
describe("anomalyTrainingFact", () => {
  it.each([
    [7, undefined, 300, { kind: "reads", days: 21 }],
    [28, 40, 300, { kind: "reads", days: 28 }],
    [15, 15, 300, { kind: "has", days: 15 }],
    [28, 2, 300, { kind: "flat", days: 2 }],
    [28, 2, 7200, { kind: "has", days: 2 }],
    [28, 0, 300, { kind: "waits", measures: 100, minutes: 540 }],
    [28, 0, 30, { kind: "waits", measures: 100, minutes: 50 }],
  ])("window %s, stream %s days, %ss measures", (window, days, measure, fact) => {
    expect(anomalyTrainingFact(window, days, measure)).toEqual(fact);
  });
});

// Mirrors absence.rs slot_resolution_for: (span + 1h) / cycle >= 3, and an hourly-or-finer bucket.
describe("anomalyBandGrouping", () => {
  it.each([60, 300, 3600])("groups %ss buckets by weekday/weekend × hour", (interval) => {
    expect(anomalyBandGrouping(interval)).toBe("weekend_hour");
  });

  it("is global for any bucket coarser than 1h", () => {
    expect(anomalyBandGrouping(3601)).toBe("global");
    expect(anomalyBandGrouping(86400)).toBe("global");
  });

  it("assumes weekday/weekend × hour while the interval is not yet valid", () => {
    expect(anomalyBandGrouping(null)).toBe("weekend_hour");
  });

  // The trainer picks from the data the stream returns: under 3 days global.
  it("labels weekday/weekend × hour with its data condition, and global as it is", () => {
    expect(anomalyExpectedGroupingKey(300)).toBe("alerts.anomaly.bandGroupingWeekendHourIfData");
    const label = String(i18n.global.t("alerts.anomaly.bandGroupingWeekendHourIfData"));
    for (const outcome of ["weekday/weekend × hour of day", "3+ days", "global"])
      expect(label).toContain(outcome);
    expect(anomalyExpectedGroupingKey(7200)).toBe("alerts.anomaly.bandGroupingGlobal");
  });
});

// Edit prefill: an untouched save must keep the band the alert already runs on.
describe("anomalyBandWidthPrefill", () => {
  it("keeps a stored band width", () => {
    expect(anomalyBandWidthPrefill({ band_width: 3.5, band_k: 4.2 })).toBe(3.5);
  });

  // Prefilling the trained k would turn an untouched save into a pinned override.
  it.each([3.2667, 3, null])(
    "is Auto without a stored band width, whatever the trained k (%s)",
    (bandK) => {
      expect(anomalyBandWidthPrefill({ band_width: null, band_k: bandK })).toBeNull();
    },
  );

  it("is Auto for a config with no band fields at all", () => {
    expect(anomalyBandWidthPrefill({})).toBeNull();
  });

  it("leaves a budget-mode alert without one, which the server rejects beside a budget", () => {
    expect(anomalyBandWidthPrefill({ alert_budget_per_day: 2, band_k: 4 })).toBeNull();
  });
});
