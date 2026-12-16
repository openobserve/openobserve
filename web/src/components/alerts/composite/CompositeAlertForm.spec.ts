// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { computed, reactive, ref } from "vue";

import CompositeAlertForm from "./CompositeAlertForm.vue";
import CompositeAlertPreview from "./CompositeAlertPreview.vue";
import CompositeChildSelector from "./CompositeChildSelector.vue";
import alertsService from "@/services/alerts";
import i18n from "@/locales";
import { FORM_CONTEXT_KEY } from "@/lib/forms/Form/OForm.types";
import {
  ALERT_SETTING_TIERS_KEY,
  useAlertSettingTiers,
} from "@/composables/alerts/useAlertSettingTiers";
import {
  alertTierContext,
  tierAvailable,
  tierIsSet,
  type AlertSettingId,
} from "@/components/alerts/alertSettingTiers";

vi.mock("@/services/alerts", () => ({
  default: { validateComposite: vi.fn() },
}));

const children = [
  { alert_id: "id-a", name: "High error rate", accessible: true, enabled: true },
  { alert_id: "id-b", name: "High latency", accessible: true, enabled: true },
];

const draft = (overrides: Record<string, unknown> = {}) => ({
  alert_type: "composite",
  name: "Checkout degraded",
  description: "",
  enabled: true,
  destinations: ["pager"],
  trigger_condition: { silence: 15 },
  composite_condition: {
    expression: "{id-a} && {id-b}",
    warning_counts_as_firing: true,
    stale_child_policy: "use_last_state",
  },
  children,
  ...overrides,
});

const validPreview = {
  valid: true,
  canonical_expression: "({id-a} && {id-b})",
  children: [],
  warnings: [],
  errors: [],
  result: true,
  result_level: "critical",
};

const mountForm = (modelValue = draft()) =>
  mount(CompositeAlertForm, {
    props: { modelValue, folderId: "default", availableChildren: children },
    global: { plugins: [i18n] },
  });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(alertsService.validateComposite).mockResolvedValue({ data: validPreview });
});

describe("CompositeAlertForm", () => {
  it("sends only the draft condition, update identity, and target folder for server validation", async () => {
    vi.mocked(alertsService.validateComposite).mockResolvedValue({ data: validPreview });
    const model = draft({ id: "composite-1" });
    const wrapper = mountForm(model);
    await flushPromises();

    expect(alertsService.validateComposite).toHaveBeenCalledWith("default", {
      composite_condition: model.composite_condition,
      composite_id: "composite-1",
      folder_id: "default",
    });
    expect(wrapper.emitted("validation")?.at(-1)?.[0]).toEqual(
      expect.objectContaining({ valid: true }),
    );
  });

  it("disables save for local selected-set mismatch before server validation", async () => {
    const wrapper = mountForm(
      draft({
        children: [...children, { alert_id: "id-c", name: "Database", accessible: true }],
      }),
    );
    await flushPromises();

    expect(wrapper.emitted("validation")?.at(-1)?.[0]).toEqual(
      expect.objectContaining({ valid: false }),
    );
    expect(alertsService.validateComposite).not.toHaveBeenCalled();
  });

  it.each(["child_is_composite", "child_not_accessible", "child_not_eligible"])(
    "keeps save blocked for server error %s",
    async (code) => {
      vi.mocked(alertsService.validateComposite).mockResolvedValue({
        data: { ...validPreview, valid: false, errors: [{ code, message: code }] },
      });
      const wrapper = mountForm();
      await flushPromises();

      expect(wrapper.find(`[data-test="alerts-composite-preview-error-${code}"]`).exists()).toBe(
        true,
      );
      expect(wrapper.emitted("validation")?.at(-1)?.[0]).toEqual(
        expect.objectContaining({ valid: false }),
      );
    },
  );

  it("keeps save blocked when a pending server validation resolves after the draft became invalid", async () => {
    let resolvePending!: (value: { data: typeof validPreview }) => void;
    vi.mocked(alertsService.validateComposite).mockReturnValueOnce(
      new Promise((resolve) => (resolvePending = resolve)) as any,
    );
    const wrapper = mountForm();
    await wrapper.setProps({
      modelValue: draft({
        composite_condition: {
          expression: "({id-a} && {id-b}",
          warning_counts_as_firing: true,
          stale_child_policy: "use_last_state",
        },
      }),
    });
    resolvePending({ data: validPreview });
    await flushPromises();

    expect(wrapper.emitted("validation")?.at(-1)?.[0]).toEqual(
      expect.objectContaining({ valid: false }),
    );
  });

  it("lays expression and settings out as setting rows with the explainer behind an info icon", () => {
    const wrapper = mountForm(draft());
    const rows = wrapper.findAll("[data-o-setting-row]");

    expect(rows.map((row) => row.attributes("data-test"))).toEqual([
      "alerts-composite-expression-row",
      "alerts-composite-warning-row",
      "alerts-composite-stale-policy-row",
    ]);
    expect(rows[0].find('[data-test="alerts-composite-expression-builder"]').exists()).toBe(true);
    expect(
      wrapper.find('[data-test="alerts-composite-expression-row-info"]').attributes("aria-label"),
    ).toBe(i18n.global.t("alerts.composite.banner"));
    expect(wrapper.text()).not.toContain(i18n.global.t("alerts.composite.banner"));
    expect(rows[2].find('[data-test="alerts-composite-stale-policy-help"]').exists()).toBe(true);
  });

  it("defaults Warning to firing and stale children to explicit use-last-state", () => {
    const wrapper = mountForm(draft());

    expect(
      wrapper
        .find('[data-test="alerts-composite-warning-counts-as-firing-btn"]')
        .attributes("aria-checked"),
    ).toBe("true");
    expect(
      wrapper.find('[data-test="alerts-composite-stale-policy"]').attributes("data-value"),
    ).toBe("use_last_state");
  });

  it("the stale-policy help follows the picked option", () => {
    const helps = ["use_last_state", "treat_as_false", "treat_as_true"].map((policy) =>
      mountForm(
        draft({
          composite_condition: { ...draft().composite_condition, stale_child_policy: policy },
        }),
      )
        .find('[data-test="alerts-composite-stale-policy-help"]')
        .text(),
    );
    expect(new Set(helps).size).toBe(3);
  });

  it("writes Warning and stale-policy control changes into the draft condition", async () => {
    const wrapper = mountForm(draft());
    type EmittingWrapper = {
      vm: { $emit: (event: string, value: unknown) => void };
    };
    const warningControl = wrapper.findComponent(
      '[data-test="alerts-composite-warning-counts-as-firing"]',
    ) as unknown as EmittingWrapper;
    const staleControl = wrapper.findComponent(
      '[data-test="alerts-composite-stale-policy"]',
    ) as unknown as EmittingWrapper;
    warningControl.vm.$emit("update:modelValue", false);
    staleControl.vm.$emit("update:modelValue", "treat_as_true");

    const updates = (wrapper.emitted("update:modelValue") ?? []) as Array<
      [
        {
          composite_condition: {
            warning_counts_as_firing: boolean;
            stale_child_policy: string;
          };
        },
      ]
    >;
    expect(
      updates.some(([value]) => value.composite_condition.warning_counts_as_firing === false),
    ).toBe(true);
    expect(updates.at(-1)?.[0].composite_condition.stale_child_policy).toBe("treat_as_true");
  });

  it("keeps an inaccessible edit child removable without revealing its state", async () => {
    const wrapper = mountForm(
      draft({
        composite_condition: {
          expression: "{id-a} && {secret-id}",
          warning_counts_as_firing: true,
          stale_child_policy: "use_last_state",
        },
        children: [children[0], { alert_id: "secret-id", accessible: false }],
      }),
    );
    const slot = wrapper.find('[data-test="alerts-composite-selected-child-secret-id"]');

    expect(slot.text()).not.toMatch(/critical|warning|ok|stale/i);
    await wrapper.find('[data-test="alerts-composite-child-remove-secret-id"]').trigger("click");
    expect(wrapper.emitted("update:modelValue")).toBeTruthy();
  });

  const childC = { alert_id: "id-c", name: "Database", accessible: true, enabled: true };
  const pick = async (expression: string, from: typeof children, ids: string[]) => {
    const wrapper = mount(CompositeAlertForm, {
      props: {
        modelValue: draft({
          children: from,
          composite_condition: { ...draft().composite_condition, expression },
        }),
        folderId: "default",
        availableChildren: [...children, childC],
      },
      global: { plugins: [i18n] },
    });
    await flushPromises();
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    wrapper.findComponent(CompositeChildSelector).vm.$emit("update:modelValue", ids);
    const [value] = wrapper.emitted("update:modelValue")!.at(-1) as [ReturnType<typeof draft>];
    return value.composite_condition.expression;
  };

  it.each([
    ["({id-a} || {id-b})", "({id-a} || {id-c})"],
    ["({id-a} && (!{id-b}))", "({id-a} && (!{id-c}))"],
  ])("swapping one alert in %s keeps its place in the logic", async (before, after) => {
    expect(await pick(before, children, ["id-a", "id-c"])).toBe(after);
  });

  it("removing one of two alerts keeps the NOT on the other", async () => {
    expect(await pick("!{id-a} || {id-b}", children, ["id-a"])).toBe("! {id-a}");
  });

  it("removing an alert leaves the OR alone while another alert is still unplaced", async () => {
    const three = [...children, childC];
    expect(await pick("{id-a} || {id-b}", three, ["id-a", "id-c"])).toBe("{id-a}");
  });

  it("ignores a slow server reply for an earlier expression once the expression turns invalid", async () => {
    let resolvePending: (value: { data: typeof validPreview }) => void = () => undefined;
    vi.mocked(alertsService.validateComposite).mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePending = resolve;
      }) as ReturnType<typeof alertsService.validateComposite>,
    );
    const wrapper = mountForm(draft());
    await flushPromises();

    await wrapper.setProps({
      modelValue: draft({
        composite_condition: {
          expression: "{id-a} &&",
          warning_counts_as_firing: true,
          stale_child_policy: "use_last_state",
        },
      }),
    });
    await flushPromises();
    resolvePending({ data: validPreview });
    await flushPromises();

    expect(wrapper.emitted("validation")?.at(-1)?.[0]).toEqual({ valid: false });
    expect(wrapper.findComponent(CompositeAlertPreview).exists()).toBe(false);
  });
});

describe("CompositeAlertForm in the sectioned editor", () => {
  const ctx = alertTierContext({
    isRealTime: "composite",
    aggregate: false,
    incidentsEnabled: false,
    oncallEnabled: false,
    suppressRepeatsEnabled: false,
  });
  const empty = () =>
    draft({
      children: [],
      composite_condition: {
        expression: "",
        warning_counts_as_firing: true,
        stale_child_policy: "use_last_state",
      },
    });

  const mountSectioned = (modelValue: ReturnType<typeof draft>) => {
    const formState = reactive({ submissionAttempts: 0 });
    const form = {
      useStore: (pick: (s: typeof formState) => unknown) => computed(() => pick(formState)),
    };
    const tiers = useAlertSettingTiers({
      available: (id) => tierAvailable(id, ctx),
      isSet: (id) => tierIsSet(id, { form: modelValue, anomaly: null }),
      showAll: ref(false),
    });
    const wrapper = mount(CompositeAlertForm, {
      props: { modelValue, folderId: "default", availableChildren: children },
      global: {
        plugins: [i18n],
        provide: { [FORM_CONTEXT_KEY]: form, [ALERT_SETTING_TIERS_KEY]: tiers },
      },
    });
    return { wrapper, formState, tiers };
  };

  it("shows no composite error before any input, and shows it once Save was tried", async () => {
    const { wrapper, formState } = mountSectioned(empty());
    await flushPromises();
    const invalid = i18n.global.t("alerts.composite.invalidExpression");
    expect(wrapper.text()).not.toContain(invalid);
    expect(wrapper.text()).toContain(i18n.global.t("alerts.form.composite.previewEmpty"));
    formState.submissionAttempts = 1;
    await flushPromises();
    expect(wrapper.text()).toContain(invalid);
  });

  it("keeps red errors back while only one alert is picked, and shows them once Save was tried", async () => {
    const { wrapper, formState } = mountSectioned(
      draft({
        children: [children[0]],
        composite_condition: {
          expression: "{id-a}",
          warning_counts_as_firing: true,
          stale_child_policy: "use_last_state",
        },
      }),
    );
    await flushPromises();
    const invalid = i18n.global.t("alerts.composite.invalidExpression");
    expect(wrapper.text()).not.toContain(invalid);
    formState.submissionAttempts = 1;
    await flushPromises();
    expect(wrapper.text()).toContain(invalid);
  });

  it.each<[AlertSettingId, string]>([
    ["compositeWarningCounts", "alerts-composite-warning-row"],
    ["compositeStalePolicy", "alerts-composite-stale-policy-row"],
  ])("%s is folded under Optional Settings with default values", async (id, row) => {
    const { wrapper, tiers } = mountSectioned(draft());
    expect(tiers.inAdvanced(id)).toBe(false);
    expect(wrapper.find(`[data-test="${row}"]`).exists()).toBe(false);
  });

  it("a non-default stale policy shows its row in the condition section, not in Advanced", async () => {
    const { wrapper, tiers } = mountSectioned(
      draft({
        composite_condition: {
          expression: "{id-a} && {id-b}",
          warning_counts_as_firing: false,
          stale_child_policy: "treat_as_false",
        },
      }),
    );
    await flushPromises();
    for (const id of ["compositeWarningCounts", "compositeStalePolicy"] as const) {
      expect(tiers.inAdvanced(id)).toBe(false);
    }
    expect(wrapper.find('[data-test="alerts-composite-stale-policy-row"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="alerts-composite-warning-row"]').exists()).toBe(true);
  });
});
