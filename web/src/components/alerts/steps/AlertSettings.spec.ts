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

// Behavior spec for the AlertSettings step. The step is a DESCENDANT of the
// ONE AddAlert <OForm>: an ancestor form provides FORM_CONTEXT_KEY, the step's
// fields bind by nested `name=` into it, and the ancestor's composed schema
// (which reuses this step's exported rule fragments) gates the submit. The
// hosts below mirror that wiring with a schema composed from
// makeAlertSettingsShape / createAlertSettingsSchema.

import { describe, it, expect, vi, afterEach } from "vitest";
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import { computed, defineComponent, inject, nextTick, ref, type Ref } from "vue";
import { createStore } from "vuex";
import { z } from "zod";
import i18n from "@/locales";
import config from "@/aws-exports";
import AlertSettings from "./AlertSettings.vue";
import { queryClient } from "@/composables/query/queryClient";
import { templatesQuery } from "@/services/alert_templates.queries";
import OForm from "@/lib/forms/Form/OForm.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { AlertSettingId } from "@/components/alerts/alertSettingTiers";
import type { AlertSuggestionId } from "@/components/alerts/alertSuggestions";
import {
  ALERT_SETTING_TIERS_KEY,
  useAlertSettingTiers,
} from "@/composables/alerts/useAlertSettingTiers";
import { ALERT_SUGGESTIONS_KEY } from "@/composables/alerts/useAlertSuggestions";
import AlertMessageLine from "@/components/alerts/AlertMessageLine.vue";
import { ALERT_FORM_CONTEXT_KEY } from "@/components/alerts/alertFormContext";
import { durationWords, everyWords } from "@/utils/alerts/alertCopy";
import { FORM_CONTEXT_KEY } from "@/lib/forms/Form/OForm.types";
import {
  makeAlertSettingsShape,
  makeSilenceSchema,
  makePeriodSchema,
  createAlertSettingsSchema,
} from "./AlertSettings.schema";

// i18n-driven messages (real locale keys) — same `t` the component renders with.
const t = (key: string, named?: Record<string, unknown>): string =>
  (i18n.global.t as any)(key, named);
const SILENCE_REQUIRED_MESSAGE = t("alerts.validation.silenceNonNegative");
const NO_DESTINATION_NOTE = t("alerts.alertSettings.noDestinationNote");

// routeToCreateDestination uses vue-router — stub it so no router plugin is needed.
vi.mock("vue-router", () => ({
  useRouter: () => ({ resolve: () => ({ href: "" }) }),
}));

function makeStore(zoConfig: Record<string, any> = {}) {
  return createStore({
    state: {
      theme: "light",
      selectedOrganization: { identifier: "test-org" },
      zoConfig: { min_auto_refresh_interval: 60, ...zoConfig },
    },
  });
}

function makeFormData(overrides: Record<string, any> = {}) {
  return {
    trigger_condition: {
      period: 10,
      silence: 10,
      frequency: 10,
      frequency_type: "minutes",
      cron: "",
      timezone: "",
      ...(overrides.trigger_condition || {}),
    },
    creates_incident: false,
    ...overrides,
  };
}

// ── DESCENDANT host (binds into an ancestor OForm — the app wiring) ─────────

// A parent form whose schema owns the SAME field paths the step binds to,
// composed from the exported schema shape (proving the fragments compose —
// AddAlert.schema.ts reuses the same fragments via createAlertSettingsSchema).
const parentSchema = z.object({ ...makeAlertSettingsShape(t) });

// Stands in for the condition row, which shows what the step publishes about the condition.
const ConditionLine = defineComponent({
  components: { AlertMessageLine },
  setup: () => ({ note: inject(ALERT_FORM_CONTEXT_KEY, null)?.conditionNote }),
  template: `<AlertMessageLine :note="note" data-test="condition-line" />`,
});
const withConditionLine = () => ({
  [ALERT_FORM_CONTEXT_KEY as symbol]: { conditionNote: ref(null) },
});

function makeDescendantHost(
  isRealTime = "true",
  defaultOverrides: Record<string, any> = {},
  formDataOverrides: Record<string, any> = {},
  destinations: string[] = [],
  validateOn: "submit" | "leave" = "submit",
) {
  return defineComponent({
    components: { OForm, AlertSettings, ConditionLine },
    setup() {
      const schema = parentSchema;
      const defaultValues = {
        trigger_condition: { silence: 10, period: 10 },
        destinations: [] as string[],
        creates_incident: false,
        ...defaultOverrides,
      };
      const formData = makeFormData(formDataOverrides);
      return { schema, defaultValues, formData, isRealTime, destinations, validateOn };
    },
    template: `
      <OForm :validate-on="validateOn" :schema="schema" :default-values="defaultValues" @submit="() => {}">
        <AlertSettings
          :form-data="formData"
          :is-real-time="isRealTime"
          :destinations="destinations"
          :formatted-destinations="['dest-a','dest-b']"
        />
        <ConditionLine />
      </OForm>
    `,
  });
}

function mountDescendant(
  isRealTime = "true",
  defaultOverrides: Record<string, any> = {},
  formDataOverrides: Record<string, any> = {},
) {
  return mount(makeDescendantHost(isRealTime, defaultOverrides, formDataOverrides), {
    global: { plugins: [makeStore(), i18n], provide: withConditionLine() },
  });
}

const hostForm = (host: any) => (host.findComponent({ name: "OForm" }).vm as any).form;

describe("AlertSettings — descendant (binds into ancestor OForm) mode", () => {
  it("does NOT render its own <OForm> — the fields bind into the parent", () => {
    const host = mountDescendant();
    // Exactly one OForm exists: the host's. The step rendered a plain wrapper.
    expect(host.findAllComponents({ name: "OForm" }).length).toBe(1);
    expect(host.findComponent(AlertSettings).exists()).toBe(true);
    // R3: no errors before the first submit.
    expect(host.find('[role="alert"]').exists()).toBe(false);
  });

  it("typing a step field updates the PARENT form's state", async () => {
    const host = mountDescendant("true");
    const parentForm = hostForm(host);

    await host.find('[data-test="alert-settings-silence-duration-input"] input').setValue("7");
    await flushPromises();

    expect(parentForm.state.values.trigger_condition.silence).toBe(7);
  });

  it("the parent handleSubmit surfaces the step's field errors", async () => {
    const host = mountDescendant("true", { trigger_condition: { silence: "", period: 10 } });
    const parentForm = hostForm(host);

    await parentForm.handleSubmit();
    await flushPromises();
    await nextTick();

    expect(parentForm.state.isValid).toBe(false);
    // The silence rule (from the composed shape) renders in the step's field.
    expect(host.text()).toContain(SILENCE_REQUIRED_MESSAGE);
  });

  it("submits with no destination and says no destination is notified", async () => {
    const host = mountDescendant("true");
    const parentForm = hostForm(host);

    await parentForm.handleSubmit();
    await flushPromises();
    await nextTick();

    expect(parentForm.state.isValid).toBe(true);
    expect(host.find('[data-test="alert-settings-destinations-error"]').exists()).toBe(false);
    expect(host.find('[data-test="alert-settings-destinations-note"]').text()).toContain(
      NO_DESTINATION_NOTE,
    );
  });

  it.each([
    ["an on-call team is set", "sre", false],
    ["the on-call team is blank", "  ", true],
  ])("shows the no-destination note only when needed: %s", (_case, team, shown) => {
    // On-call teams only page in enterprise and cloud builds.
    const isEnterprise = config.isEnterprise;
    config.isEnterprise = "true";
    try {
      const host = mountDescendant("true", {}, { oncall_team: team });
      expect(host.find('[data-test="alert-settings-destinations-note"]').exists()).toBe(shown);
    } finally {
      config.isEnterprise = isEnterprise;
    }
  });

  it("passes submit when valid — the remind row stores a number", async () => {
    const host = mountDescendant("true", { destinations: ["dest-a"] });
    const parentForm = hostForm(host);

    await host.find('[data-test="alert-settings-silence-duration-input"] input').setValue("5");
    await flushPromises();

    await parentForm.handleSubmit();
    await flushPromises();

    expect(parentForm.state.isValid).toBe(true);
    expect(parentForm.state.values.trigger_condition.silence).toBe(5);
  });

  it.each([
    ["remind", "alert-settings-silence-duration-input", "alert-settings-silence-error", "-1", "5"],
    [
      "must last",
      "alert-settings-pending-period-input",
      "alert-settings-pending-period-error",
      "-1",
      "2",
    ],
    [
      "keep firing",
      "alert-settings-keep-firing-for-input",
      "alert-settings-keep-firing-error",
      "-1",
      "5",
    ],
  ])(
    "the %s field shows its error once left, then clears when fixed",
    async (_, inputId, errorId, bad, good) => {
      const host = mount(makeDescendantHost("false", {}, {}, [], "leave"), {
        global: { plugins: [makeStore(), i18n] },
      });
      const input = () => host.find(`[data-test="${inputId}"] input`);
      const error = () => host.find(`[data-test="${errorId}"]`);
      await input().setValue(bad);
      await new Promise((resolve) => setTimeout(resolve, 350));
      await flushPromises();
      expect(error().exists()).toBe(false);
      await input().trigger("blur");
      await vi.waitFor(() => expect(error().exists()).toBe(true));
      await input().setValue(good);
      await vi.waitFor(() => expect(error().exists()).toBe(false), { timeout: 1500 });
    },
  );

  it("blocks submit when silence is negative (schema ≥ 0)", async () => {
    const host = mountDescendant("true", { destinations: ["dest-a"] });
    const parentForm = hostForm(host);

    await host.find('[data-test="alert-settings-silence-duration-input"] input').setValue("-1");
    await flushPromises();

    await parentForm.handleSubmit();
    await flushPromises();

    expect(parentForm.state.isValid).toBe(false);
  });

  it("a look-back edit leaves Check every, its cron and Notify at most every alone", () => {
    // AddAlert writes the emitted trigger_condition back into the ONE form (setFieldValue).
    const host = mountDescendant("false");
    const step = host.findComponent(AlertSettings);

    (step.vm as any).handlePeriodChange("15");

    const events = step.emitted("update:trigger") as any[];
    const trigger = events[events.length - 1][0];
    expect(trigger).toMatchObject({ period: "15", silence: 10 });
    expect(trigger.frequency).toBeUndefined();
    expect(trigger.cron).toBeUndefined();
    expect(trigger.timezone).toBeTruthy();
  });

  it("a long look back still leaves Notify at most every and the cron alone", () => {
    const host = mountDescendant("false");
    const step = host.findComponent(AlertSettings);

    (step.vm as any).handlePeriodChange("300");

    const events = step.emitted("update:trigger") as any[];
    const trigger = events[events.length - 1][0];
    expect(trigger).toMatchObject({ period: "300", silence: 10 });
    expect(trigger.cron).toBeUndefined();
  });

  describe("Check every, look back and Notify at most every", () => {
    type TriggerValues = Record<string, unknown>;
    interface LiveForm {
      useStore: <T>(
        selector: (state: { values: { trigger_condition: TriggerValues } }) => T,
      ) => Ref<T>;
      setFieldValue: (name: string, value: unknown) => void;
      reset: (values: Record<string, unknown>) => void;
      state: { values: { trigger_condition: TriggerValues } };
    }

    // Wires the step like AddAlert: formData is the live form read-view and update:trigger writes back into the form.
    const LiveStep = defineComponent({
      components: { AlertSettings },
      setup() {
        const form = inject(FORM_CONTEXT_KEY) as LiveForm;
        const formData = form.useStore((state) => state.values);
        const onTrigger = (trigger: TriggerValues) =>
          form.setFieldValue("trigger_condition", trigger);
        return { formData, onTrigger };
      },
      template: `
        <AlertSettings
          :form-data="formData"
          is-real-time="false"
          :destinations="[]"
          :formatted-destinations="[]"
          @update:trigger="onTrigger"
        />
      `,
    });

    const defaults = { period: 10, frequency: 10, silence: 10, frequency_type: "minutes" };

    const mountLive = (
      trigger: TriggerValues = defaults,
      minAutoRefreshInterval = 60,
      values: Record<string, unknown> = {},
      context: Record<string, unknown> = {},
    ) =>
      mount(
        defineComponent({
          components: { OForm, LiveStep, ConditionLine },
          setup: () => ({
            schema: parentSchema,
            defaultValues: { trigger_condition: { ...trigger }, destinations: [], ...values },
          }),
          template: `
            <OForm :schema="schema" :default-values="defaultValues" @submit="() => {}">
              <LiveStep />
              <ConditionLine />
            </OForm>
          `,
        }),
        {
          global: {
            plugins: [makeStore({ min_auto_refresh_interval: minAutoRefreshInterval }), i18n],
            provide: {
              [ALERT_FORM_CONTEXT_KEY as symbol]: { conditionNote: ref(null), ...context },
            },
          },
        },
      );

    const liveForm = (host: VueWrapper) =>
      (host.findComponent({ name: "OForm" }).vm as unknown as { form: LiveForm }).form;

    // Re-seeds the whole form, as an edit load, a prefill or the JSON editor does (resetForm).
    const loadTrigger = async (host: VueWrapper, trigger: TriggerValues) => {
      liveForm(host).reset({
        trigger_condition: { ...trigger },
        query_condition: {},
        destinations: [],
      });
      await flushPromises();
      return liveForm(host).state.values.trigger_condition;
    };

    // The look back's field sits on the condition line; it reaches the step as handlePeriodChange.
    const typePeriod = async (host: VueWrapper, value: string) => {
      (host.findComponent(AlertSettings).vm as any).handlePeriodChange(value);
      await flushPromises();
      return liveForm(host).state.values.trigger_condition;
    };

    // QueryConfig's Check every writes the stored minutes, then emits the whole trigger.
    const typeCheckEvery = async (host: VueWrapper, minutes: number) => {
      const form = liveForm(host);
      form.setFieldValue("trigger_condition.frequency", minutes);
      form.setFieldValue("trigger_condition", { ...form.state.values.trigger_condition });
      await flushPromises();
      return form.state.values.trigger_condition;
    };

    it("editing Check every leaves the look back alone", async () => {
      const host = mountLive();

      expect(await typeCheckEvery(host, 5)).toMatchObject({ period: 10, frequency: 5 });
    });

    const saved = { period: 15, frequency: 5, silence: 30, frequency_type: "minutes" };

    it("keeps a hand-written cron schedule when only the period changes", async () => {
      const host = mountLive();
      await loadTrigger(host, {
        ...saved,
        frequency_type: "cron",
        cron: "0 9 * * *",
        timezone: "UTC",
      });

      const trigger = await typePeriod(host, "20");

      expect(trigger.period).toBe("20");
      expect(trigger.cron).toBe("0 9 * * *");
    });

    const note = (host: VueWrapper, dataTest: string) => host.find(`[data-test="${dataTest}"]`);
    const click = async (host: VueWrapper, dataTest: string) => {
      await note(host, `${dataTest}-action`).trigger("click");
      await flushPromises();
      return liveForm(host).state.values.trigger_condition;
    };
    it.each([
      { name: "an untouched default follows them silently", warns: false },
      { name: "a value the user typed stays and warns in amber", typed: "10", warns: true },
      { name: "a saved alert's value stays and warns in amber", values: { id: "a1" }, warns: true },
    ])("Notify at most every under the checks: $name", async (row) => {
      const host = mountLive(defaults, 60, row.values);
      if (row.typed) {
        await host
          .find('[data-test="alert-settings-silence-duration-input"] input')
          .setValue(row.typed);
        await new Promise((resolve) => setTimeout(resolve, 350));
      }

      const trigger = await typeCheckEvery(host, 60);

      expect(trigger.silence).toBe(row.warns ? 10 : 60);
      expect(note(host, "alert-settings-silence-hint").exists()).toBe(row.warns);
    });

    it("a typed wait still stands after the step remounts on a continued draft", async () => {
      const host = mountLive({ ...defaults, silence: 5 }, 60, { _ui: { silenceTyped: true } });
      await flushPromises();
      expect(liveForm(host).state.values.trigger_condition.silence).toBe(5);
    });

    it("a Must last loaded after mount reads in hours, and typing keeps them", async () => {
      const host = mountLive(defaults, 60, { pending_period_sec: 0, _ui: { pendingPeriod: 0 } });
      liveForm(host).reset({
        trigger_condition: { ...defaults },
        pending_period_sec: 120,
        _ui: { pendingPeriod: 2 },
      });
      await flushPromises();
      const settings = host.findComponent(AlertSettings).vm as any;
      expect(settings.pendingPeriodUnit).toBe("hours");
      const input = host.find('[data-test="alert-settings-pending-period-input"] input');
      expect((input.element as HTMLInputElement).value).toBe("2");
      await input.setValue("3");
      await vi.waitFor(() => expect(liveForm(host).state.values.pending_period_sec).toBe(180));
      expect(settings.pendingPeriodUnit).toBe("hours");
    });

    it.each([
      { name: "80 groups firing per group", count: 80, multi: true, warns: true },
      { name: "2 groups firing per group", count: 2, multi: true, warns: false },
      { name: "80 groups in one alert", count: 80, multi: false, warns: false },
      {
        name: "80 groups with repeats suppressed",
        count: 80,
        multi: true,
        suppress: true,
        warns: false,
      },
    ])("Notify at most every warns about $name", (row) => {
      const query_condition = {
        type: "custom",
        aggregation: { multi_alert: row.multi, group_by: ["pod"], having: {} },
      };
      const previewStatus = computed(() => ({
        wouldTrigger: true,
        grouped: true,
        count: row.count,
      }));
      const host = mountLive(
        defaults,
        60,
        { query_condition, suppress_repeats: !!row.suppress },
        { previewStatus },
      );
      expect(note(host, "alert-settings-silence-many-groups").exists()).toBe(row.warns);
    });

    const hourlyCron = {
      ...defaults,
      frequency_type: "cron",
      cron: "0 0 * * * *",
      timezone: "UTC",
    };
    it("an hourly cron leaves an untouched wait alone, with nothing in amber", async () => {
      const host = mountLive(hourlyCron);
      await flushPromises();
      expect(liveForm(host).state.values.trigger_condition.silence).toBe(10);
      expect(note(host, "alert-settings-silence-hint").exists()).toBe(false);
    });

    it("a wait raised for hourly checks goes back when the schedule turns to an hourly cron", async () => {
      const host = mountLive(defaults, 60);
      expect((await typeCheckEvery(host, 60)).silence).toBe(60);
      liveForm(host).setFieldValue("trigger_condition", { ...hourlyCron, silence: 60 });
      await flushPromises();
      expect(liveForm(host).state.values.trigger_condition.silence).toBe(10);
    });

    it("a saved hourly cron's short wait is explained, without offering the hour that skips a check", async () => {
      const host = mountLive(hourlyCron, undefined, { id: "a1" });
      await flushPromises();
      expect(note(host, "alert-settings-silence-hint").exists()).toBe(true);
      expect(note(host, "alert-settings-silence-hint-action").exists()).toBe(false);
    });

    it("Notify at most every shorter than the checks: the amber line's action matches them", async () => {
      const host = mountLive(defaults, 60, { id: "a1" });
      const hint = () => note(host, "alert-settings-silence-hint");
      expect(hint().exists()).toBe(false);

      await typeCheckEvery(host, 60);
      expect(note(host, "alert-settings-silence-hint-text").text()).toBe(
        t("alerts.form.remind.noEffect", { every: everyWords(60, i18n.global.t as any) }),
      );

      expect(await click(host, "alert-settings-silence-hint")).toMatchObject({ silence: 60 });
      expect(hint().exists()).toBe(false);
    });

    it.each([
      {
        name: "Must last over one check",
        values: { pending_period_sec: 10, _ui: { pendingPeriod: 10 } },
        line: "alert-settings-pending-period-warning",
      },
      {
        name: "a lowest value over non-overlapping checks",
        values: {
          query_condition: {
            type: "custom",
            aggregation: { function: "min", having: { column: "v", operator: ">", value: 1 } },
          },
        },
        line: "alert-settings-breach-warning",
      },
    ])(
      "$name warns in amber; its action checks more often and keeps the look back",
      async (row) => {
        const host = mountLive(defaults, 60, row.values);
        expect(note(host, `${row.line}-action`).text()).toBe(
          t("alerts.guard.checkEvery", { every: everyWords(2, i18n.global.t as any) }),
        );

        expect(await click(host, row.line)).toMatchObject({ period: 10, frequency: 2 });
        expect(note(host, row.line).exists()).toBe(false);
      },
    );
  });

  describe("a lowest or highest value over the window already means it stayed across", () => {
    const query = (fn: string, operator: string) => ({
      query_condition: {
        type: "custom",
        aggregation: { function: fn, having: { column: "v", operator, value: 1 } },
      },
    });
    const holdLine = (host: VueWrapper) => host.find('[data-test="alert-settings-hold-window"]');

    it.each([
      ["min above", query("min", ">"), true],
      ["max below", query("max", "<="), true],
      ["avg above", query("avg", ">"), false],
      ["min below", query("min", "<"), false],
    ])("%s: Must last says whether it is needed", (_case, values, covered) => {
      const host = mountDescendant("false", {
        ...values,
        trigger_condition: { silence: 10, period: 10 },
      });
      expect(holdLine(host).exists()).toBe(covered);
      if (covered) expect(holdLine(host).classes()).not.toContain("text-status-warning-text");
    });

    it("Must last on top of it warns amber on the condition with the total wait, and turns off in one click", async () => {
      const host = mountDescendant("false", {
        ...query("min", ">"),
        trigger_condition: { silence: 10, period: 10, frequency: 2 },
        pending_period_sec: 20,
        _ui: { pendingPeriod: 20 },
      });
      const stacks = host.find('[data-test="alert-settings-hold-stacks"]');
      expect(holdLine(host).classes()).not.toContain("text-status-warning-text");
      expect(stacks.classes()).toContain("text-status-warning-text");
      expect(host.find('[data-test="alert-settings-hold-stacks-text"]').text()).toBe(
        t("alerts.form.holdFor.windowStacks", { total: durationWords(30, i18n.global.t as any) }),
      );

      await host.find('[data-test="alert-settings-hold-stacks-action"]').trigger("click");
      await flushPromises();
      expect(hostForm(host).state.values.pending_period_sec).toBe(0);
      expect(host.find('[data-test="alert-settings-hold-stacks"]').exists()).toBe(false);
    });
  });

  it("period cleared: emits update:trigger without cascading", () => {
    const host = mountDescendant("false");
    const step = host.findComponent(AlertSettings);

    (step.vm as any).handlePeriodChange("");

    const events = step.emitted("update:trigger") as any[];
    expect(events).toBeTruthy();
    const trigger = events[events.length - 1][0];
    expect(trigger.period).toBe("");
    // No cascade on an empty/invalid period — silence keeps its prior value.
    expect(trigger.silence).toBe(10);
  });

  it("preserves every data-test (scheduled branch)", () => {
    const host = mountDescendant("false");
    for (const dt of [
      "alert-settings-silence-duration-input",
      "alert-destinations-select",
      "alert-settings-refresh-destinations-btn",
      "create-destination-btn",
    ]) {
      expect(host.find(`[data-test="${dt}"]`).exists()).toBe(true);
    }
  });
});

// ── Creates Incident: enterprise/cloud + incidents_enabled only ─────────────
// Incidents is an enterprise feature: the OSS backend always reports
// `incidents_enabled: false`, and the enterprise one only correlates when it
// is on. The toggle follows the same gate as the Incidents menu.
// A recovery closes what a firing delivered, so with nowhere to send there is nothing to recover.
describe("AlertSettings — Notify on recovery with nowhere to send", () => {
  const SWITCH = '[data-test="alert-notify-on-recovery-toggle-btn"]';
  const mountScheduled = (recoveryOn: boolean, destinations: string[] = []) =>
    mount(
      makeDescendantHost(
        "false",
        { notify_on_recovery: recoveryOn },
        { notify_on_recovery: recoveryOn },
        destinations,
      ),
      { global: { plugins: [makeStore(), i18n] } },
    );
  const recoveryFieldShown = (host: any) =>
    host
      .findAllComponents({ name: "AlertDestinationsField" })
      .some(
        (field: any) => field.props("label") === t("alerts.alertSettings.recoveryDestinations"),
      );

  it("cannot be turned on without a destination", () => {
    expect(mountScheduled(false).find(SWITCH).attributes("disabled")).toBeDefined();
  });

  // Left on from before, it must stay switchable so the user can clear it.
  it("can still be turned off, but hides what it would send", () => {
    const host = mountScheduled(true);
    expect(host.find(SWITCH).attributes("disabled")).toBeUndefined();
    expect(host.find('[data-test^="alert-notify-on-recovery-plan-"]').exists()).toBe(false);
    expect(recoveryFieldShown(host)).toBe(false);
  });

  it("works as before once a destination is picked", () => {
    const host = mountScheduled(true, ["dest-a"]);
    expect(host.find(SWITCH).attributes("disabled")).toBeUndefined();
    expect(host.find('[data-test="alert-notify-on-recovery-plan-dest-a"]').exists()).toBe(true);
    expect(recoveryFieldShown(host)).toBe(true);
  });
});

// A picked AutoResolve is somewhere a firing goes, but it gets no recovery message.
describe("AlertSettings — an AutoResolve as the only target", () => {
  const SWITCH = '[data-test="alert-notify-on-recovery-toggle-btn"]';
  const mountWithPick = (selected: string[], reaching = selected) => {
    const picks = {
      shown: true,
      options: [{ label: "Restart payments pods", value: "s1" }],
      selected,
      reaching,
      pick: vi.fn(),
    };
    const host = mount(
      defineComponent({
        components: { OForm, AlertSettings },
        setup: () => ({
          schema: parentSchema,
          defaultValues: {
            trigger_condition: { silence: 10, period: 10 },
            destinations: [] as string[],
            creates_incident: false,
            notify_on_recovery: false,
          },
          formData: makeFormData({ notify_on_recovery: false }),
          picks,
        }),
        template: `
          <OForm :schema="schema" :default-values="defaultValues" @submit="() => {}">
            <AlertSettings
              :form-data="formData"
              is-real-time="false"
              :destinations="[]"
              :formatted-destinations="['dest-a']"
              :auto-resolve-picks="picks"
            />
          </OForm>`,
      }),
      { global: { plugins: [makeStore(), i18n] } },
    );
    return { host, picks };
  };
  const field = (host: any) =>
    host
      .findAllComponents({ name: "AlertDestinationsField" })
      .find((f: any) => f.props("label") === undefined);

  it("does not say the alert notifies nobody", () => {
    const { host } = mountWithPick(["s1"]);
    expect(host.find('[data-test="alert-settings-destinations-note"]').exists()).toBe(false);
    expect(host.find('[data-test="alert-settings-destinations-status"]').text()).toBe(
      t("alerts.alertSettings.sendsToStatus", { targets: "Restart payments pods" }),
    );
  });

  it("says the alert notifies nobody when its only AutoResolve is paused", () => {
    const { host } = mountWithPick(["s1"], []);
    expect(host.find('[data-test="alert-settings-destinations-note"]').text()).toContain(
      NO_DESTINATION_NOTE,
    );
  });

  it("keeps recovery off, which needs a destination or an on-call team", () => {
    const { host } = mountWithPick(["s1"]);
    expect(host.find(SWITCH).attributes("disabled")).toBeDefined();
    expect(host.find('[data-test="alert-notify-on-recovery-disabled-reason"]').exists()).toBe(true);
  });

  it("offers the AutoResolve group in Destinations and hands picks to the parent's picks", () => {
    const { host, picks } = mountWithPick([]);
    expect(field(host).props("autoResolveOptions")).toEqual(picks.options);
    field(host).vm.$emit("update:autoResolves", ["s1"]);
    expect(picks.pick).toHaveBeenCalledWith(["s1"]);
  });
});

// Jira keeps one ticket per alert, so its recovery is a comment there, not a new message.
describe("AlertSettings — Notify on recovery summary for Jira", () => {
  const destinationObjects = [
    { name: "ops-jira", type: "http", destination_type_name: "jira" },
    { name: "ops-slack", type: "http", destination_type_name: "slack", template: "ops-card" },
  ];
  const mountPlan = (destinations: string[], recoveryDestinations: string[] = []) =>
    mount(
      defineComponent({
        components: { OForm, AlertSettings },
        setup: () => ({
          schema: parentSchema,
          defaultValues: { trigger_condition: { silence: 10, period: 10 }, destinations },
          formData: makeFormData({ notify_on_recovery: true }),
          destinations,
          destinationObjects,
          recoveryDestinations,
        }),
        template: `
          <OForm :schema="schema" :default-values="defaultValues" @submit="() => {}">
            <AlertSettings
              :form-data="formData"
              is-real-time="false"
              :destinations="destinations"
              :destination-objects="destinationObjects"
              :recovery-destinations="recoveryDestinations"
            />
          </OForm>
        `,
      }),
      { global: { plugins: [makeStore(), i18n] } },
    );
  const planText = (destinations: string[], recoveryDestinations: string[] = []) =>
    mountPlan(destinations, recoveryDestinations)
      .findAll('[data-test^="alert-notify-on-recovery-plan-"]')
      .map((row) => row.text());
  const comment = t("alerts.alertSettings.recoveryJiraComment");
  const message = t("alerts.alertSettings.recoveryChatMessage");

  it("says a Jira destination comments on the open ticket", () => {
    expect(comment).toBe("comment on the open ticket");
    expect(planText(["ops-jira", "ops-slack"])).toEqual([
      `ops-jira — ${comment}`,
      `ops-slack — ${message}`,
    ]);
  });

  it("says the same when the recovery is redirected to Jira", () => {
    expect(planText(["ops-slack"], ["ops-jira"])).toEqual([`ops-jira — ${comment}`]);
  });

  it.each([
    ["{alert_name} fired", true],
    ["[{alert_status}] {alert_name}", false],
  ])("reads the row from template body %j", (body, warns) => {
    const looksNew = t("alerts.alertSettings.recoveryLooksNew", { template: "ops-card" });
    queryClient.setQueryData(templatesQuery("test-org").queryKey, [{ name: "ops-card", body }]);
    const host = mountPlan(["ops-slack"]);
    expect(host.find('[data-test="alert-notify-on-recovery-plan-ops-slack"]').text()).toBe(
      `ops-slack — ${warns ? looksNew : message}`,
    );
    expect(host.find('[data-test="alert-notify-on-recovery-hint"]').exists()).toBe(false);
    queryClient.clear();
  });

  it("shows the template hint only when a destination renders the template", () => {
    const hint = '[data-test="alert-notify-on-recovery-hint"]';
    expect(mountPlan(["ops-jira"]).find(hint).exists()).toBe(false);
    expect(mountPlan(["ops-slack"], ["ops-jira"]).find(hint).exists()).toBe(false);
    expect(mountPlan(["ops-jira", "ops-slack"]).find(hint).exists()).toBe(true);
  });
});

describe("AlertSettings — Creates Incident toggle visibility", () => {
  const original = { isEnterprise: config.isEnterprise, isCloud: config.isCloud };
  afterEach(() => {
    config.isEnterprise = original.isEnterprise;
    config.isCloud = original.isCloud;
  });

  it.each([
    ["hidden in OSS with the flag off", "false", "false", false, false],
    ["hidden in OSS even with the flag on", "false", "false", true, false],
    ["hidden in enterprise with Incidents disabled", "true", "false", false, false],
    ["hidden in enterprise before /config loads", "true", "false", undefined, false],
    ["shown in enterprise with Incidents enabled", "true", "false", true, true],
    ["shown in cloud with Incidents enabled", "false", "true", true, true],
  ])("%s", (_label, isEnterprise, isCloud, incidentsEnabled, visible) => {
    config.isEnterprise = isEnterprise;
    config.isCloud = isCloud;
    const host = mount(makeDescendantHost("false"), {
      global: { plugins: [makeStore({ incidents_enabled: incidentsEnabled }), i18n] },
    });
    expect(host.find('[data-test="alert-creates-incident-toggle"]').exists()).toBe(visible);
  });

  it("appears once /config reports incidents enabled", async () => {
    config.isEnterprise = "true";
    const store = makeStore();
    const host = mount(makeDescendantHost("false"), { global: { plugins: [store, i18n] } });
    expect(host.find('[data-test="alert-creates-incident-toggle"]').exists()).toBe(false);

    store.state.zoConfig.incidents_enabled = true;
    await nextTick();
    expect(host.find('[data-test="alert-creates-incident-toggle"]').exists()).toBe(true);
  });
});

describe("AlertSettings — incident title preview", () => {
  const original = config.isEnterprise;
  afterEach(() => {
    config.isEnterprise = original;
  });

  it("fills alert fields and keeps row placeholders as chips", async () => {
    config.isEnterprise = "true";
    const host = mount(
      defineComponent({
        components: { OForm, AlertSettings },
        setup: () => ({
          schema: parentSchema,
          defaultValues: {
            trigger_condition: { silence: 10, period: 10 },
            destinations: [] as string[],
            creates_incident: true,
          },
          formData: makeFormData({
            creates_incident: true,
            name: "HighErrors",
            incident_title_template: "{alert_name}: {service} on {host}",
          }),
        }),
        template: `
          <OForm :schema="schema" :default-values="defaultValues" @submit="() => {}">
            <AlertSettings :form-data="formData" is-real-time="false" :destinations="[]" />
          </OForm>
        `,
      }),
      { global: { plugins: [makeStore({ incidents_enabled: true }), i18n] } },
    );
    expect(host.find('[data-test="alert-incident-title-preview"]').text()).toContain(
      "HighErrors: {service} on {host}",
    );
  });
});

describe("AlertSettings — Create incident toggle by alert type", () => {
  const mountType = (isRealTime: string) => {
    config.isEnterprise = "true";
    return mount(
      defineComponent({
        components: { OForm, AlertSettings },
        setup: () => ({
          schema: parentSchema,
          defaultValues: {
            trigger_condition: { silence: 10, period: 10 },
            destinations: [] as string[],
            creates_incident: true,
          },
          formData: makeFormData({
            creates_incident: true,
            incident_title_template: "{alert_name} fired",
          }),
          isRealTime,
        }),
        template: `
          <OForm :schema="schema" :default-values="defaultValues" @submit="() => {}">
            <AlertSettings :form-data="formData" :is-real-time="isRealTime" :destinations="[]" />
          </OForm>
        `,
      }),
      { global: { plugins: [makeStore({ incidents_enabled: true }), i18n] } },
    );
  };

  it("hides the toggle and its fields for real-time alerts", () => {
    const host = mountType("true");
    expect(host.find('[data-test="alert-creates-incident-toggle"]').exists()).toBe(false);
    expect(host.find('[data-test="alert-incident-title-template-input"]').exists()).toBe(false);
    expect(host.find('[data-test="alert-incident-title-preview"]').exists()).toBe(false);
  });

  it("shows the toggle for scheduled alerts", () => {
    const host = mountType("false");
    expect(host.find('[data-test="alert-creates-incident-toggle"]').exists()).toBe(true);
    expect(host.find('[data-test="alert-incident-title-template-input"]').exists()).toBe(true);
    expect(host.find('[data-test="alert-incident-title-preview"]').exists()).toBe(true);
  });
});

// ── silence: blank must FAIL, but 0 must PASS ───────────────────────────────
// The rule is zero-safe (0 minutes of silence is legal), which is exactly why it
// cannot use `z.coerce.number()`: `Number("") === 0` would sail through
// `.min(0)`, save, and then `parseInt("")` in getAlertPayload yields NaN, which
// JSON-serialises to `null`. Pre-migration validate() rejected ""/null outright.
describe("AlertSettings.schema — silence blank-vs-zero (parseInt→null trap)", () => {
  const SILENCE_MESSAGE = t("alerts.validation.silenceNonNegative");
  const silence = makeSilenceSchema(t);

  const firstError = (result: any): string | undefined =>
    result.success ? undefined : result.error.issues[0]?.message;

  it.each([[""], [null], [undefined]])(
    "REJECTS blank silence (%o) with the exact pre-migration message",
    (value: any) => {
      const result = silence.safeParse(value);
      expect(result.success).toBe(false);
      expect(firstError(result)).toBe(SILENCE_MESSAGE);
    },
  );

  it("ACCEPTS silence 0 (zero cooldown is valid — must not be caught as blank)", () => {
    const result = silence.safeParse(0);
    expect(result.success).toBe(true);
    expect(result.data).toBe(0);
  });

  it("REJECTS a part of a minute, which the payload would cut", () => {
    expect(silence.safeParse(2.5).error?.issues[0].message).toBe(
      t("alerts.validation.wholeMinutes"),
    );
    expect(silence.safeParse("150").success).toBe(true);
  });

  it("REJECTS a negative silence with the same message", () => {
    const result = silence.safeParse(-1);
    expect(result.success).toBe(false);
    expect(firstError(result)).toBe(SILENCE_MESSAGE);
  });

  it("ACCEPTS the STRING '5' from OFormInput and yields the NUMBER 5", () => {
    const result = silence.safeParse("5");
    expect(result.success).toBe(true);
    expect(result.data).toBe(5);
    expect(typeof result.data).toBe("number");
  });

  it("REJECTS a non-numeric silence", () => {
    expect(silence.safeParse("abc").success).toBe(false);
  });

  it("blocks a whole-form submit when silence is blank (composed rule)", () => {
    const schema = createAlertSettingsSchema(t, false);
    const result = schema.safeParse({
      trigger_condition: { silence: "", period: 10 },
      destinations: ["email"],
      creates_incident: false,
    });
    expect(result.success).toBe(false);
    expect(result.success ? [] : result.error.issues.map((i: any) => i.message)).toContain(
      SILENCE_MESSAGE,
    );
  });
});

// Guard: the silence fix must NOT have changed period. Period keeps
// z.coerce.number().min(1) — "" coerces to 0 which already fails .min(1), so the
// blank case is accidentally but genuinely covered. Pinned so a future
// "consistency" refactor cannot silently loosen it.
describe("AlertSettings.schema — period rules unchanged by the silence fix", () => {
  const PERIOD_MESSAGE = t("alerts.validation.periodPositive");
  const period = makePeriodSchema(t);

  it.each([[""], [0], [-1]])("REJECTS period %o", (value: any) => {
    const result = period.safeParse(value);
    expect(result.success).toBe(false);
    expect(result.success ? "" : result.error.issues[0].message).toBe(PERIOD_MESSAGE);
  });

  it("ACCEPTS period 1 and the string '10'", () => {
    expect(period.safeParse(1).success).toBe(true);
    expect(period.safeParse("10").success).toBe(true);
  });

  it("skips the incident title rule for real-time, which hides the field", () => {
    const base = {
      trigger_condition: { silence: 10, period: 10 },
      destinations: ["email"],
      creates_incident: true,
      incident_title_template: "x".repeat(2000),
    };
    expect(createAlertSettingsSchema(t, false).safeParse(base).success).toBe(false);
    expect(createAlertSettingsSchema(t, true).safeParse(base).success).toBe(true);
  });

  it("leaves the realtime period branch unconstrained (deliberate — Rule ④)", () => {
    // Realtime does not render the period input, so it must not gain a min rule.
    const realtime = createAlertSettingsSchema(t, true);
    const result = realtime.safeParse({
      trigger_condition: { silence: 10, period: 0 },
      destinations: ["email"],
      creates_incident: false,
    });
    expect(result.success).toBe(true);
  });
});

// ── Destinations are optional: the field notes that no destination is notified instead of erroring ──
describe("AlertSettings.schema — destinations are optional", () => {
  const schema = createAlertSettingsSchema(t, false);
  const base = {
    trigger_condition: { silence: 10, period: 10 },
    creates_incident: false,
  };

  it.each([
    ["no destination", { destinations: [] }],
    ["the key absent", {}],
    ["a destination", { destinations: ["email"] }],
  ])("ACCEPTS %s", (_case, targets) => {
    expect(schema.safeParse({ ...base, ...targets }).success).toBe(true);
  });

  it("still REJECTS a destination list that is not an array", () => {
    expect(schema.safeParse({ ...base, destinations: "email" }).success).toBe(false);
  });
});

// ── Destinations control wiring ──────────────────────────────────────────────
// AlertTargetsSelect is props-in / events-out and the ancestor AddAlert does the
// setFieldValue. These pin that wiring.
describe("AlertSettings — destinations control", () => {
  const findTargets = (host: any) => host.findComponent({ name: "AlertTargetsSelect" });

  it("renders AlertTargetsSelect instead of a name=-bound destinations select", () => {
    const host = mountDescendant();
    expect(findTargets(host).exists()).toBe(true);
    // The old control is gone — if it came back, both would write `destinations`.
    expect(host.find('[data-test="alert-destinations-select"]').exists()).toBe(true);
  });

  it("keeps the original data-test hooks (e2e contract)", () => {
    const host = mountDescendant();
    expect(host.find('[data-test="alert-destinations-select"]').exists()).toBe(true);
    expect(host.find('[data-test="alert-settings-refresh-destinations-btn"]').exists()).toBe(true);
    expect(host.find('[data-test="create-destination-btn"]').exists()).toBe(true);
  });

  it("gives the warning picker its own data-test hooks so e2e locators stay unique", () => {
    const host = mountDescendant("false");
    for (const hook of ["alert-settings-refresh-destinations-btn", "create-destination-btn"]) {
      expect(host.findAll(`[data-test="${hook}"]`)).toHaveLength(1);
      expect(host.findAll(`[data-test="warning-${hook}"]`)).toHaveLength(1);
    }
    expect(host.find('[data-test="warning-alert-destinations-select"]').exists()).toBe(true);
  });

  it("forwards the destinations props down to the control", () => {
    const host = mountDescendant();
    const targets = findTargets(host);
    expect(targets.props("destinations")).toEqual([]);
    expect(targets.props("destinationOptions")).toEqual(["dest-a", "dest-b"]);
  });

  it("describes each destination to the picker from the org's destination objects", () => {
    const host = mount(
      defineComponent({
        components: { OForm, AlertSettings },
        setup: () => ({ schema: parentSchema, formData: makeFormData() }),
        template: `
          <OForm :schema="schema" :default-values="{ trigger_condition: { silence: 10, period: 10 } }">
            <AlertSettings :form-data="formData" is-real-time="false" :formatted-destinations="['ops']"
              :destination-objects="[{ name: 'ops', type: 'email', emails: ['oncall@x.io'] }]" />
          </OForm>
        `,
      }),
      { global: { plugins: [makeStore(), i18n] } },
    );
    expect(findTargets(host).props("describe")).toEqual({
      ops: {
        type: t("components.badge.destinationType.email"),
        target: "oncall@x.io",
        usedBy: null,
      },
    });
  });

  // The step does NOT write the form itself — it bubbles (AddAlert owns the single write).
  it("re-emits update:destinations from the control", async () => {
    const host = mountDescendant();
    const step = host.findComponent(AlertSettings);

    await findTargets(host).vm.$emit("update:destinations", ["dest-a"]);
    await nextTick();

    expect(step.emitted("update:destinations")![0]).toEqual([["dest-a"]]);
  });

  it("refresh bubbles refresh:destinations", async () => {
    const host = mountDescendant();
    const step = host.findComponent(AlertSettings);

    await findTargets(host).vm.$emit("refresh");
    await flushPromises();

    expect(step.emitted("refresh:destinations")).toBeTruthy();
  });

  it("shows the no-destination note under the control before any submit", () => {
    const host = mountDescendant("true");
    expect(host.text()).toContain(NO_DESTINATION_NOTE);
  });
});

// ── Sectioned editor: tiers, sentence rows and units (phase 1) ───────────────
describe("AlertSettings — notify and timing in their sections", () => {
  const original = { isEnterprise: config.isEnterprise };
  afterEach(() => {
    config.isEnterprise = original.isEnterprise;
    document.body.innerHTML = "";
  });

  const SLOTS = [
    "settingsNotify",
    "settingsNotifyMore",
    "settingsNotifyOptional",
    "settingsHold",
    "conditionCooldown",
    "conditionFiring",
  ];
  function mountSectioned(
    isRealTime: string,
    defaults: Record<string, any> = {},
    opts: { reveal?: AlertSettingId[]; destinations?: string[] } = {},
  ) {
    const targets = Object.fromEntries(
      SLOTS.map((slot) => [slot, document.body.appendChild(document.createElement("div"))]),
    );
    const tiers = useAlertSettingTiers({
      available: () => true,
      isSet: () => false,
    });
    (opts.reveal ?? []).forEach(tiers.reveal);
    const applied: Partial<Record<AlertSuggestionId, () => void>> = {};
    const suggestions = {
      current: () => null,
      add: vi.fn(),
      notNow: vi.fn(),
      onApply: (id: AlertSuggestionId, handler: () => void) => {
        applied[id] = handler;
        return () => {};
      },
    };
    const host = mount(
      defineComponent({
        components: { OForm, AlertSettings },
        setup: () => ({
          schema: parentSchema,
          defaultValues: {
            trigger_condition: { silence: 10, period: 10, frequency: 5, frequency_type: "minutes" },
            destinations: opts.destinations ?? [],
            creates_incident: false,
            ...defaults,
          },
          targets,
          isRealTime,
          destinations: opts.destinations ?? [],
        }),
        template: `
          <OForm :schema="schema" :default-values="defaultValues" @submit="() => {}">
            <AlertSettings :form-data="defaultValues" :is-real-time="isRealTime"
              :destinations="destinations" :section-targets="targets" />
          </OForm>
        `,
      }),
      {
        attachTo: document.body,
        global: {
          plugins: [makeStore({ incidents_enabled: true }), i18n],
          provide: {
            [ALERT_SETTING_TIERS_KEY as symbol]: tiers,
            [ALERT_SUGGESTIONS_KEY as symbol]: suggestions,
          },
        },
      },
    );
    const values = () => hostForm(host).state.values;
    const inSlot = (slot: string, dataTest: string) =>
      !!targets[slot].querySelector(`[data-test="${dataTest}"]`);
    return { host, tiers, applied, values, inSlot, targets };
  }
  const unitSelect = (host: VueWrapper, dataTest: string) =>
    host.findAllComponents(OSelect).find((s) => s.attributes("data-test") === dataTest)!;
  const amountInput = (host: VueWrapper, dataTest: string) =>
    host.findAllComponents(OInput).find((i) => i.attributes("data-test") === dataTest)!;

  it.each([
    ["false", "conditionCooldown"],
    ["composite", "conditionCooldown"],
    ["true", "settingsNotifyOptional"],
  ])("Notify at most every is in its own slot (is_real_time %s)", (kind, slot) => {
    const { inSlot } = mountSectioned(kind);
    expect(inSlot(slot, "alert-settings-silence-duration-input")).toBe(true);
    expect(inSlot("settingsNotify", "alert-settings-silence-duration-input")).toBe(false);
  });

  it.each([
    [90, "90", "min"],
    [240, "4", "h"],
  ])(
    "an untouched remind row shows silence %d as %s %s and writes nothing",
    (silence, amount, unit) => {
      const { host, values } = mountSectioned("true", {
        trigger_condition: { silence, period: 10, frequency: 5 },
      });
      expect(amountInput(host, "alert-settings-silence-duration-input").props("modelValue")).toBe(
        Number(amount),
      );
      expect(unitSelect(host, "alert-settings-silence-unit-select").props("modelValue")).toBe(unit);
      expect(values().trigger_condition.silence).toBe(silence);
      expect(host.findComponent(AlertSettings).emitted("update:trigger")).toBeUndefined();
    },
  );

  it("4 h saves silence 240", async () => {
    const { host, values } = mountSectioned("true");
    await unitSelect(host, "alert-settings-silence-unit-select").vm.$emit("update:modelValue", "h");
    await amountInput(host, "alert-settings-silence-duration-input").vm.$emit(
      "update:modelValue",
      "4",
    );
    expect(values().trigger_condition.silence).toBe(240);
  });

  it("keep firing 90 s shows 90 seconds and 2 min saves 120", async () => {
    const { host, values } = mountSectioned(
      "false",
      { keep_firing_for: 90 },
      { reveal: ["keepFiring"] },
    );
    const input = () => amountInput(host, "alert-settings-keep-firing-for-input");
    const unit = () => unitSelect(host, "alert-settings-keep-firing-unit-select");
    expect([input().props("modelValue"), unit().props("modelValue")]).toEqual([90, "seconds"]);
    await unit().vm.$emit("update:modelValue", "min");
    expect(values().keep_firing_for).toBe(90);
    await input().vm.$emit("update:modelValue", "2");
    expect(values().keep_firing_for).toBe(120);
  });

  it.each([
    ["alert-settings-pending-period-input", "pending_period_sec"],
    ["alert-settings-keep-firing-for-input", "keep_firing_for"],
  ])("an added, unset %s reads Off and writes nothing", (dataTest, field) => {
    const unset = { pending_period_sec: 0, keep_firing_for: 0, _ui: { pendingPeriod: 0 } };
    const { host, values } = mountSectioned("false", unset, {
      reveal: ["holdFor", "keepFiring"],
    });
    const input = amountInput(host, dataTest);
    expect([input.props("modelValue"), input.props("placeholder")]).toEqual(["", t("common.off")]);
    expect(values()[field]).toBe(0);
    host.unmount();
  });

  it("the incident switch stays in place when it turns on and off, with its title below while on", async () => {
    config.isEnterprise = "true";
    const { host, values, inSlot } = mountSectioned(
      "false",
      { creates_incident: true, name: "High errors" },
      { reveal: ["createsIncident"] },
    );
    const shows = () => [
      inSlot("settingsNotifyMore", "alert-creates-incident-toggle"),
      inSlot("settingsNotifyMore", "alert-incident-title-template-input"),
    ];
    const press = async () => {
      const toggle = document.querySelector('[data-test="alert-creates-incident-toggle"]')!;
      ((toggle.matches("button") ? toggle : toggle.querySelector("button")) as HTMLElement).click();
      await flushPromises();
    };
    expect(shows()).toEqual([true, true]);
    const title = document.querySelector('[data-test="alert-incident-title-template-input"]')!;
    const input = title.matches("input") ? title : title.querySelector("input");
    expect(input?.getAttribute("placeholder")).toBe("High errors");
    await press();
    expect(values().creates_incident).toBe(false);
    expect(shows()).toEqual([true, false]);
    await press();
    expect(values().creates_incident).toBe(true);
    expect(shows()).toEqual([true, true]);
    host.unmount();
  });

  it("recovery destinations stay hidden while recovery is off", () => {
    const { inSlot } = mountSectioned(
      "false",
      { notify_on_recovery: false },
      {
        reveal: ["recovery"],
        destinations: ["dest-a"],
      },
    );
    expect(inSlot("settingsNotifyMore", "alert-notify-on-recovery-toggle")).toBe(true);
    expect(inSlot("settingsNotifyMore", "alert-notify-on-recovery-plan-dest-a")).toBe(false);
    expect(document.body.textContent).not.toContain(t("alerts.alertSettings.recoveryDestinations"));
  });

  it("the recovery, keep-firing and Must last suggestions apply their values", () => {
    const { applied, values } = mountSectioned("false");
    applied.recovery!();
    applied.keepFiring!();
    applied.holdFor!();
    expect(values().notify_on_recovery).toBe(true);
    expect(values().keep_firing_for).toBe(600);
    expect(values().pending_period_sec).toBe(10);
  });

  it.each([
    ["holdFor", "pending_period_sec"],
    ["keepFiring", "keep_firing_for"],
  ] as const)("a jump that opens the %s row leaves the setting off", async (id, field) => {
    const { tiers, values } = mountSectioned("false");
    tiers.reveal(id);
    await flushPromises();
    expect(Number(values()[field]) || 0).toBe(0);
  });

  it("Must last shows as a sentence once set, with no Remove", async () => {
    const { inSlot } = mountSectioned(
      "false",
      {
        pending_period_sec: 10,
        _ui: { pendingPeriod: 10 },
      },
      { reveal: ["holdFor"] },
    );
    expect(inSlot("settingsHold", "add-alert-hold-for-row")).toBe(true);
    expect(document.querySelector('[data-test="add-alert-hold-for-row-remove"]')).toBeNull();
  });

  it.each([
    [10, 10, "alerts.guard.mustLastOneCheckFix"],
    [10, 5, "alerts.guard.mustLastOneCheckFix"],
    [10, 15, "alerts.validation.pendingPeriodNotMultiple"],
    [1, 1, "alerts.guard.mustLastOneCheck"],
    [1, 10, null],
  ])("checks every %i min with Must last %i min warns %s", (frequency, pending, key) => {
    const { targets } = mountSectioned(
      "false",
      {
        trigger_condition: { silence: 10, period: 10, frequency, frequency_type: "minutes" },
        pending_period_sec: pending,
        _ui: { pendingPeriod: pending },
      },
      { reveal: ["holdFor"] },
    );
    const warning = targets.settingsHold.querySelector(
      '[data-test="alert-settings-pending-period-warning-text"]',
    );
    const every = everyWords(frequency, i18n.global.t as any);
    expect(warning?.textContent?.trim() ?? null).toBe(key && t(key, { every, minutes: frequency }));
  });

  const perSvc = { query_condition: { aggregation: { multi_alert: true, group_by: ["svc"] } } };
  it.each([
    ["true", {}, "alerts.form.remind.realtimeHelp", null],
    ["false", {}, "alerts.form.remind.whileFiring", null],
    ["false", perSvc, "alerts.form.remind.whileFiringEach", "per svc"],
  ])("Notify at most every explains itself for is_real_time %s %j", (kind, values, key, scope) => {
    const { targets } = mountSectioned(kind, values);
    const slot = kind === "true" ? targets.settingsNotifyOptional : targets.conditionCooldown;
    const row = slot.querySelector('[data-test="alert-settings-silence-row"]')!;
    expect(row.textContent).toContain(t(key, { labels: "svc" }));
    const shown = slot.querySelector('[data-test="alert-settings-silence-scope"]');
    expect(shown?.textContent?.trim() ?? null).toBe(scope);
  });

  it("composite Must last lives in the condition section", () => {
    const { inSlot } = mountSectioned("composite", {}, { reveal: ["holdFor"] });
    expect(inSlot("settingsHold", "add-alert-hold-for-row")).toBe(true);
    expect(inSlot("conditionCooldown", "alert-settings-pending-period-input")).toBe(false);
  });
});
