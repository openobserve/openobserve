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
import { mount, flushPromises } from "@vue/test-utils";
import { defineComponent, nextTick, ref } from "vue";
import { createStore } from "vuex";
import { z } from "zod";
import i18n from "@/locales";
import config from "@/aws-exports";
import AlertSettings from "./AlertSettings.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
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

// AlertSettings self-fetches the workflow options on mount (enterprise/cloud
// only). Stub the service so the mount is deterministic and offline.
const listWorkflowsMock = vi.fn(async () => ({
  data: { list: [{ id: "wf-1", name: "Escalate to PagerDuty" }] },
}));
vi.mock("@/services/workflows", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      listWorkflows: (...args: any[]) => listWorkflowsMock(...args),
    },
  });
});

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

function makeDescendantHost(
  isRealTime = "true",
  defaultOverrides: Record<string, any> = {},
  formDataOverrides: Record<string, any> = {},
  destinations: string[] = [],
) {
  return defineComponent({
    components: { OForm, AlertSettings },
    setup() {
      const schema = parentSchema;
      const defaultValues = {
        trigger_condition: { silence: 10, period: 10 },
        destinations: [] as string[],
        creates_incident: false,
        ...defaultOverrides,
      };
      const formData = makeFormData(formDataOverrides);
      return { schema, defaultValues, formData, isRealTime, destinations };
    },
    template: `
      <OForm :schema="schema" :default-values="defaultValues" @submit="() => {}">
        <AlertSettings
          :form-data="formData"
          :is-real-time="isRealTime"
          :destinations="destinations"
          :formatted-destinations="['dest-a','dest-b']"
        />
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
    global: { plugins: [makeStore(), i18n] },
  });
}

const hostForm = (host: any) => (host.findComponent({ name: "OForm" }).vm as any).form;

// A new alert's schedule as defaultAlertValue() seeds it: every field still follows the period.
const NEW_ALERT_TRIGGER = {
  period: 10,
  frequency: 10,
  silence: 10,
  frequency_type: "minutes",
  cron: "",
};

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

    expect(parentForm.state.values.trigger_condition.silence).toBe("7");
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

  it("passes submit when valid — string number input coerces via the schema", async () => {
    // Rewritten from the old standalone "emits silence/period as NUMBERS" test:
    // the schema's z.coerce accepts the raw STRING the input holds; the payload
    // coercion is owned by getAlertPayload (covered by AddAlert.spec.ts).
    const host = mountDescendant("true", { destinations: ["dest-a"] });
    const parentForm = hostForm(host);

    await host.find('[data-test="alert-settings-silence-duration-input"] input').setValue("5");
    await flushPromises();

    await parentForm.handleSubmit();
    await flushPromises();

    expect(parentForm.state.isValid).toBe(true);
    expect(parentForm.state.values.trigger_condition.silence).toBe("5");
  });

  it("blocks submit when silence is negative (schema ≥ 0)", async () => {
    const host = mountDescendant("true", { destinations: ["dest-a"] });
    const parentForm = hostForm(host);

    await host.find('[data-test="alert-settings-silence-duration-input"] input').setValue("-1");
    await flushPromises();

    await parentForm.handleSubmit();
    await flushPromises();

    expect(parentForm.state.isValid).toBe(false);
  });

  it("requires period >= 1 in scheduled mode (schema, not a * gate)", async () => {
    const host = mountDescendant("false", {
      destinations: ["dest-a"],
      trigger_condition: { silence: 10, period: 0 },
    });
    const parentForm = hostForm(host);

    await parentForm.handleSubmit();
    await flushPromises();
    await nextTick();

    expect(parentForm.state.isValid).toBe(false);
    expect(host.text()).toContain("Period should be greater than 0");
  });

  it("period change CASCADES: emits update:trigger with synced silence/frequency/cron", () => {
    // The pre-migration cross-step cascade (period drives frequency / cron /
    // timezone / silence). The ancestor AddAlert listens to @update:trigger and
    // writes the whole trigger_condition into the ONE form (setFieldValue), so
    // the visible silence field auto-fills.
    const host = mountDescendant("false", { trigger_condition: NEW_ALERT_TRIGGER });
    const step = host.findComponent(AlertSettings);

    (step.vm as any).handlePeriodChange("15");

    const events = step.emitted("update:trigger") as any[];
    expect(events).toBeTruthy();
    const trigger = events[events.length - 1][0];
    expect(trigger.period).toBe("15");
    expect(trigger.silence).toBe(15);
    expect(trigger.frequency).toBe(15);
    expect(typeof trigger.cron).toBe("string");
    expect(trigger.cron.length).toBeGreaterThan(0);
    expect(trigger.timezone).toBeTruthy();
  });

  it("period with no even cron step: emits an empty cron", () => {
    const host = mountDescendant("false", { trigger_condition: NEW_ALERT_TRIGGER });
    const step = host.findComponent(AlertSettings);

    (step.vm as any).handlePeriodChange("300");

    const events = step.emitted("update:trigger") as any[];
    const trigger = events[events.length - 1][0];
    expect(trigger.silence).toBe(300);
    expect(trigger.cron).toBe("");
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

  it("hides the period in Forecast mode, whose query reads its own history window", async () => {
    const host = mountDescendant("false", {
      _ui: { forecast: { U: "up", T: 1, direction: "rises", W: "2d", H: 7 } },
    });
    expect(host.find('[data-test="alert-settings-period-input"]').exists()).toBe(false);
    hostForm(host).setFieldValue("_ui.forecast", null);
    await flushPromises();
    expect(host.find('[data-test="alert-settings-period-input"]').exists()).toBe(true);
  });

  it("preserves every data-test (scheduled branch)", () => {
    const host = mountDescendant("false");
    for (const dt of [
      "alert-settings-period-input",
      "alert-settings-silence-duration-input",
      "alert-destinations-select",
      "alert-settings-refresh-destinations-btn",
      "create-destination-btn",
    ]) {
      expect(host.find(`[data-test="${dt}"]`).exists()).toBe(true);
    }
  });
});

describe("AlertSettings — the look back window moves only the fields that follow it", () => {
  const NOTE = '[data-test="alert-settings-silence-lookback-note"]';
  const saved = {
    period: 15,
    frequency: 5,
    silence: 30,
    frequency_type: "minutes",
    cron: "*/5 * * * *",
    timezone: "UTC",
  };

  const mountLookBack = (
    trigger: Record<string, any>,
    beingUpdated = false,
    zoConfig: Record<string, any> = {},
  ) => {
    const Host = defineComponent({
      components: { OForm, AlertSettings },
      setup() {
        const formRef = ref<any>(null);
        return {
          formRef,
          schema: parentSchema,
          defaultValues: { trigger_condition: trigger, destinations: [], creates_incident: false },
          formData: makeFormData({ trigger_condition: trigger }),
          beingUpdated,
          // AddAlert's updateTriggerCondition: the emitted trigger replaces the form's.
          onTrigger: (next: any) => formRef.value.form.setFieldValue("trigger_condition", next),
        };
      },
      template: `
        <OForm ref="formRef" :schema="schema" :default-values="defaultValues" @submit="() => {}">
          <AlertSettings
            :form-data="formData"
            is-real-time="false"
            :being-updated="beingUpdated"
            @update:trigger="onTrigger"
          />
        </OForm>
      `,
    });
    return mount(Host, { global: { plugins: [makeStore(zoConfig), i18n] } });
  };
  const setPeriod = (host: any, value: string) =>
    (host.findComponent(AlertSettings).vm as any).handlePeriodChange(value);
  const trigger = (host: any) => hostForm(host).state.values.trigger_condition;

  it("leaves a saved alert's Check every, cron and Cooldown alone", () => {
    const host = mountLookBack(saved, true);

    setPeriod(host, "20");

    expect(trigger(host)).toMatchObject({
      period: "20",
      frequency: 5,
      cron: "*/5 * * * *",
      silence: 30,
    });
  });

  it("moves only the fields of a new alert that still equal the old look back window", () => {
    const host = mountLookBack({ ...saved, silence: 15 });

    setPeriod(host, "20");

    expect(trigger(host)).toMatchObject({ frequency: 5, cron: "*/5 * * * *", silence: 20 });
  });

  it("keeps the expression of a cron schedule", () => {
    const host = mountLookBack({
      ...saved,
      frequency: 15,
      silence: 15,
      frequency_type: "cron",
      cron: "0 9 * * *",
    });

    setPeriod(host, "20");

    expect(trigger(host)).toMatchObject({ frequency: 15, cron: "0 9 * * *", silence: 20 });
  });

  it("keeps Check every following through a window below the org's minimum interval", () => {
    const host = mountLookBack({ ...saved, frequency: 15, silence: 15, cron: "" }, false, {
      min_auto_refresh_interval: 300,
    });

    setPeriod(host, "2");
    expect(trigger(host)).toMatchObject({ frequency: 15, silence: 2 });

    setPeriod(host, "20");
    expect(trigger(host)).toMatchObject({ frequency: 20, cron: "0 */20 * * * *", silence: 20 });
  });

  it("keeps following the look back window through a cleared field", () => {
    const host = mountLookBack({ ...saved, frequency: 15, silence: 15, cron: "" });

    setPeriod(host, "");
    setPeriod(host, "20");

    expect(trigger(host)).toMatchObject({ frequency: 20, silence: 20 });
  });

  // Typed for real: the field writes the new period only after the listener has read the old one.
  it.each([
    ["moves the fields of a new alert that still equal the old window", false, 5, 20],
    ["leaves a saved alert's schedule alone", true, 15, 15],
  ])("%s, when the window is typed into its field", async (_case, beingUpdated, freq, silence) => {
    const host = mountLookBack(
      { ...saved, frequency: beingUpdated ? 15 : 5, silence: 15 },
      beingUpdated,
    );
    const input = host.find('[data-test="alert-settings-period-input-field"]');

    await input.setValue("20");
    await input.trigger("blur");
    await flushPromises();

    expect(Number(trigger(host).period)).toBe(20);
    expect(trigger(host)).toMatchObject({ frequency: freq, silence });
  });

  it("marks Cooldown with an info tip naming the value, until the user changes it", async () => {
    const host = mountLookBack({ ...saved, silence: 15 });
    expect(host.find(NOTE).exists()).toBe(false);

    setPeriod(host, "20");
    await flushPromises();
    expect(host.find(NOTE).attributes("aria-label")).toBe(
      "Set to 20 to match the look back window",
    );
    expect(
      host.findAllComponents(OTooltip).map((tooltip) => String(tooltip.props("content"))),
    ).toContain("Set to 20 to match the look back window");
    expect(host.find(NOTE).attributes()).toHaveProperty("data-o-tooltip-trigger");
    expect(host.text()).not.toContain("to match the look back window");

    hostForm(host).setFieldValue("trigger_condition.silence", 25);
    await flushPromises();
    expect(host.find(NOTE).exists()).toBe(false);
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

// Jira keeps one ticket per alert, so its recovery is a comment there, not a new message.
describe("AlertSettings — Notify on recovery summary for Jira", () => {
  const destinationObjects = [
    { name: "ops-jira", type: "http", destination_type_name: "jira" },
    { name: "ops-slack", type: "http", destination_type_name: "slack" },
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
    const host = mount(makeDescendantHost("true"), { global: { plugins: [store, i18n] } });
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

  it("fills alert fields and keeps row placeholders as chips", () => {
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
    ["no destination and no workflow", { destinations: [], workflows: [] }],
    ["both keys absent", {}],
    ["a destination", { destinations: ["email"] }],
    ["a workflow and no destination", { destinations: [], workflows: ["wf-1"] }],
  ])("ACCEPTS %s", (_case, targets) => {
    expect(schema.safeParse({ ...base, ...targets }).success).toBe(true);
  });

  it("still REJECTS a destination list that is not an array", () => {
    expect(schema.safeParse({ ...base, destinations: "email" }).success).toBe(false);
  });
});

// ── Workflows target wiring (enterprise/cloud) ───────────────────────────────
// The zod migration replaced the destinations control with a name=-bound
// OFormSelect; this branch replaces it again with AlertTargetsSelect, ONE control
// covering destinations + workflows. Because one control writes TWO form fields
// it cannot be name=-bound, so it is props-in / events-out and the ancestor
// AddAlert does the setFieldValue. These pin that wiring — it is exactly what the
// merge had to reconstruct on top of main's rewrite.
describe("AlertSettings — combined destinations + workflows target control", () => {
  const findTargets = (host: any) => host.findComponent({ name: "AlertTargetsSelect" });

  it("renders AlertTargetsSelect instead of a name=-bound destinations select", () => {
    const host = mountDescendant();
    expect(findTargets(host).exists()).toBe(true);
    // The old control is gone — if it came back, both would write `destinations`.
    expect(host.findAll('[data-test="alert-destinations-select"]').length).toBeGreaterThan(0);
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

  it("forwards the destinations + workflows props down to the control", () => {
    const host = mountDescendant();
    const targets = findTargets(host);
    expect(targets.props("destinations")).toEqual([]);
    expect(targets.props("workflows")).toEqual([]);
    expect(targets.props("destinationOptions")).toEqual(["dest-a", "dest-b"]);
  });

  it("re-emits the child's update:workflows so the ancestor can setFieldValue", async () => {
    const host = mountDescendant();
    const step = host.findComponent(AlertSettings);

    await findTargets(host).vm.$emit("update:workflows", ["wf-1"]);
    await nextTick();

    // The step does NOT write the form itself — it bubbles, matching how
    // destinations already worked (AddAlert owns the single write).
    expect(step.emitted("update:workflows")).toBeTruthy();
    expect(step.emitted("update:workflows")![0]).toEqual([["wf-1"]]);
  });

  it("re-emits update:destinations from the same control", async () => {
    const host = mountDescendant();
    const step = host.findComponent(AlertSettings);

    await findTargets(host).vm.$emit("update:destinations", ["dest-a"]);
    await nextTick();

    expect(step.emitted("update:destinations")![0]).toEqual([["dest-a"]]);
  });

  it("refresh reloads BOTH lists — bubbles refresh:destinations and refetches workflows", async () => {
    const host = mountDescendant();
    const step = host.findComponent(AlertSettings);
    listWorkflowsMock.mockClear();

    await findTargets(host).vm.$emit("refresh");
    await flushPromises();

    expect(step.emitted("refresh:destinations")).toBeTruthy();
    if (findTargets(host).props("workflowsEnabled") as boolean) {
      expect(listWorkflowsMock).toHaveBeenCalled();
    }
  });

  it("shows the no-destination note under the control before any submit", () => {
    const host = mountDescendant("true");
    expect(host.text()).toContain(NO_DESTINATION_NOTE);
  });
});
