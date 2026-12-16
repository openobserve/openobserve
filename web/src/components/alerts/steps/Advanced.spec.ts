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

// Behavior spec for the Advanced step. The step is a DESCENDANT of the ONE
// AddAlert <OForm>: an ancestor form provides FORM_CONTEXT_KEY and the fields
// bind by nested `name=` (template / context_attributes[i].* / description /
// row_template / row_template_type) into it. The host below mirrors that
// wiring with the same composed schema fragment AddAlert.schema.ts exports.
//
// Includes the MANDATORY Rule-① field-array delete test: with ≥3 context-variable
// rows, deleting a NON-last row must leave the RENDERED inputs (not just
// form.state.values) shifted correctly — proving the v-for `:key` is the array
// index, not a stable id.

import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { defineComponent, nextTick, provide, ref } from "vue";
import Advanced from "./Advanced.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import { createAdvancedSchema } from "@/components/alerts/AddAlert.schema";
import config from "@/aws-exports";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { tierIsSet, type AlertSettingId } from "@/components/alerts/alertSettingTiers";
import {
  ALERT_SETTING_TIERS_KEY,
  useAlertSettingTiers,
} from "@/composables/alerts/useAlertSettingTiers";

const listTeamsMock = vi.fn().mockResolvedValue({ data: [] });
vi.mock("@/services/oncall", () => ({
  default: {
    listTeams: (...args: unknown[]) => listTeamsMock(...args),
  },
}));

vi.mock("@/utils/zincutils", async () => {
  const actual: any = await vi.importActual("@/utils/zincutils");
  let n = 0;
  return {
    ...actual,
    getUUID: vi.fn(() => `uuid-${++n}`),
  };
});

// The help drawer pulls extra deps we do not exercise here.
const globalCfg = {
  global: {
    plugins: [i18n, store],
    stubs: { AlertSettingsHelpDrawer: true },
  },
};

// ── DESCENDANT host (binds into an ancestor OForm — the app wiring) ─────────

function makeDescendantHost(initialRows: any[] = []) {
  return defineComponent({
    components: { OForm, Advanced },
    setup() {
      const schema = createAdvancedSchema();
      const defaultValues = {
        template: "",
        context_attributes: initialRows,
        description: "",
        row_template: "",
        row_template_type: "String",
      };
      return { schema, defaultValues };
    },
    template: `
      <OForm :schema="schema" :default-values="defaultValues" @submit="() => {}">
        <Advanced :context-attributes="[]" />
      </OForm>
    `,
  });
}

function mountDescendant(initialRows: any[] = []) {
  return mount(makeDescendantHost(initialRows), globalCfg);
}

const hostForm = (host: any) => (host.findComponent({ name: "OForm" }).vm as any).form;

describe("Advanced — descendant (binds into ancestor OForm) mode", () => {
  it("does NOT render its own <OForm> — fields bind into the parent", () => {
    const host = mountDescendant();
    expect(host.findAllComponents({ name: "OForm" }).length).toBe(1);
    expect(host.findComponent(Advanced).exists()).toBe(true);
    expect(host.find(".step-advanced").exists()).toBe(true);
  });

  it("typing a variable key updates the PARENT form's state", async () => {
    const host = mountDescendant([{ id: "1", key: "", value: "" }]);
    const parentForm = hostForm(host);

    await host.find('[data-test="alert-variables-key-input"] input').setValue("env");
    await flushPromises();

    expect(parentForm.state.values.context_attributes[0].key).toBe("env");
  });

  it("shows the empty-state add button; adding pushes a row into the PARENT form (no emit)", async () => {
    const host = mountDescendant();
    const parentForm = hostForm(host);

    expect(host.find('[data-test="alert-variables-add-btn"]').exists()).toBe(true);
    await host.find('[data-test="alert-variables-add-btn"]').trigger("click");
    await flushPromises();

    expect(parentForm.state.values.context_attributes.length).toBe(1);
    // descendant mode is form-owned → no emit
    expect(host.findComponent(Advanced).emitted("update:contextAttributes")).toBeFalsy();
  });

  it("keeps a ready-made alert's provenance out of the rows while the form still saves it", async () => {
    const host = mountDescendant([
      { id: "1", key: "library_id", value: "k8s/oom" },
      { id: "2", key: "library_hash", value: "abc" },
    ]);
    await flushPromises();
    expect(host.findAll('[data-test="alert-variables-key-input"]')).toHaveLength(0);
    expect(host.find('[data-test="alert-variables-add-btn"]').exists()).toBe(true);
    expect(hostForm(host).state.values.context_attributes).toHaveLength(2);
  });

  it("typing description / row template writes into the PARENT form", async () => {
    const host = mountDescendant();
    const parentForm = hostForm(host);

    await host
      .find('[data-test="add-alert-description-textarea"] textarea')
      .setValue("a description");
    await flushPromises();
    expect(parentForm.state.values.description).toBe("a description");

    await host.find('[data-test="add-alert-row-input-textarea"] textarea').setValue("row tmpl");
    await flushPromises();
    expect(parentForm.state.values.row_template).toBe("row tmpl");
  });

  it.each(["add-alert-description-textarea", "add-alert-row-input-textarea"])(
    "a focused %s scrolls itself back into view after it grows",
    async (dataTest) => {
      const host = mountDescendant();
      const reveal = vi.fn();
      const field = host.find(`[data-test="${dataTest}"] textarea`);
      (field.element as HTMLElement).scrollIntoView = reveal;
      await field.trigger("focusin");
      await flushPromises();
      expect(reveal).toHaveBeenCalledWith({ block: "nearest" });
    },
  );

  it("template select + row-template-type toggle write into the PARENT form", async () => {
    const host = mountDescendant();
    const parentForm = hostForm(host);

    // The OForm* wrappers bind the inner control's update:model-value to
    // field.handleChange — drive that path directly.
    host
      .findComponent('[data-test="advanced-template-override-select"]')
      .vm.$emit("update:model-value", "tmpl-a");
    await flushPromises();
    expect(parentForm.state.values.template).toBe("tmpl-a");

    host
      .findComponent('[data-test="add-alert-row-template-type-toggle"]')
      .vm.$emit("update:model-value", "Json");
    await flushPromises();
    expect(parentForm.state.values.row_template_type).toBe("Json");
  });

  it("applying a template from the help drawer writes into the PARENT form", async () => {
    const host = mountDescendant();
    const parentForm = hostForm(host);

    (host.findComponent(Advanced).vm as any).onApplyTemplate("tmpl-b");
    await flushPromises();

    expect(parentForm.state.values.template).toBe("tmpl-b");
    expect(host.findComponent(Advanced).emitted("update:template")).toBeFalsy();
  });

  it("preserves every data-test", () => {
    const host = mountDescendant([{ id: "1", key: "env", value: "prod" }]);
    for (const dt of [
      "advanced-template-info-btn",
      "advanced-variables-info-btn",
      "advanced-template-override-select",
      "alert-variables-key-input",
      "alert-variables-value-input",
      "alert-variables-delete-variable-btn",
      "alert-variables-add-variable-btn",
      "add-alert-row-input-info-btn",
      "add-alert-row-template-type-toggle",
      "add-alert-row-input-textarea",
    ]) {
      expect(host.find(`[data-test="${dt}"]`).exists()).toBe(true);
    }
  });

  // ── MANDATORY Rule-① field-array delete test ───────────────────────────────
  it("deleting a NON-last row leaves the RENDERED inputs correct (:key=index)", async () => {
    const host = mountDescendant([
      { id: "a", key: "env", value: "prod" },
      { id: "b", key: "region", value: "us" },
      { id: "c", key: "tier", value: "gold" },
    ]);
    const parentForm = hostForm(host);

    const renderedKeys = () =>
      host
        .findAllComponents(OFormInput)
        .filter((c: any) => /^context_attributes\[\d+\]\.key$/.test(c.props("name")))
        .map((c: any) => c.findComponent(OInput).props("modelValue"));
    const renderedValues = () =>
      host
        .findAllComponents(OFormInput)
        .filter((c: any) => /^context_attributes\[\d+\]\.value$/.test(c.props("name")))
        .map((c: any) => c.findComponent(OInput).props("modelValue"));

    expect(renderedKeys()).toEqual(["env", "region", "tier"]);

    // delete the MIDDLE row (index 1 = "region")
    await host.findAll('[data-test="alert-variables-delete-variable-btn"]')[1].trigger("click");
    await flushPromises();
    await nextTick();

    // form data is correct...
    expect(parentForm.state.values.context_attributes.map((r: any) => r.key)).toEqual([
      "env",
      "tier",
    ]);
    // ...AND the RENDERED inputs shifted correctly (would be ["env",""] with a
    // stable-id :key — the exact bug this test guards against).
    expect(renderedKeys()).toEqual(["env", "tier"]);
    expect(renderedValues()).toEqual(["prod", "gold"]);
  });
});

// The picker is the escape hatch for an alert whose identity dimensions cannot
// express its owner. It must not appear at all on a build with on-call off,
// where naming a team would page nobody.
describe("Advanced — on-call team picker", () => {
  const setOnCall = (enabled: boolean | undefined) => {
    store.state.zoConfig = { ...store.state.zoConfig, oncall_enabled: enabled };
  };

  afterEach(() => {
    setOnCall(undefined);
    vi.clearAllMocks();
  });

  it("stays hidden when on-call is disabled, and asks the API for nothing", async () => {
    setOnCall(false);
    const host = mountDescendant();
    await flushPromises();

    expect(host.find('[data-test="alert-oncall-team-select"]').exists()).toBe(false);
    expect(listTeamsMock).not.toHaveBeenCalled();
  });

  it("gives the Priority select the team picker's width, so 'Not set (pages as P2)' is not cut", async () => {
    setOnCall(true);
    const host = mountDescendant();
    await flushPromises();

    const selects = host.findAllComponents({ name: "OFormSelect" });
    const widthOf = (name: string) => selects.find((s) => s.props("name") === name)?.props("width");
    expect(widthOf("priority")).toBe(widthOf("oncall_team"));
  });

  it("renders the team options when on-call is enabled", async () => {
    setOnCall(true);
    listTeamsMock.mockResolvedValueOnce({
      data: [
        { id: "tm_pay", name: "Payments" },
        { id: "tm_plat", name: "Platform" },
      ],
    });

    const host = mountDescendant();
    await flushPromises();

    const select = host.find('[data-test="alert-oncall-team-select"]');
    expect(select.exists()).toBe(true);
    expect(listTeamsMock).toHaveBeenCalledOnce();

    const options = host.findComponent({ name: "Step6Advanced" }).vm.oncallTeamOptions as Array<{
      label: string;
      value: string;
    }>;
    expect(options).toEqual([
      { label: "Payments", value: "tm_pay" },
      { label: "Platform", value: "tm_plat" },
    ]);
  });

  describe("while the license locks on-call", () => {
    const lockOnCall = () => {
      store.state.zoConfig = {
        ...store.state.zoConfig,
        oncall_enabled: false,
        features: { ...store.state.zoConfig.features, oncall: "locked" },
        feature_names: { oncall: "On-Call" },
      };
    };
    const seedTeam = async (host: any, team: string, names?: Record<string, string>) => {
      hostForm(host).setFieldValue("oncall_team", team);
      hostForm(host).setFieldValue("_ui", { lockedTargetNames: names });
      await flushPromises();
    };
    const options = (host: any) =>
      host.findComponent({ name: "Step6Advanced" }).vm.oncallTeamOptions;
    let savedConfig: any;
    const edition = { isEnterprise: config.isEnterprise, isCloud: config.isCloud };

    beforeEach(() => {
      savedConfig = store.state.zoConfig;
      config.isEnterprise = "true";
      lockOnCall();
    });
    afterEach(() => {
      store.state.zoConfig = savedConfig;
      Object.assign(config, edition);
    });

    it("shows nothing, not even a lock, on an OSS build", async () => {
      config.isEnterprise = "false";
      config.isCloud = "false";
      const host = mountDescendant();
      await seedTeam(host, "tm_sre", { tm_sre: "Platform SRE" });
      expect(host.find('[data-test="alert-oncall-team-select"]').exists()).toBe(false);
      expect(host.find('[data-test="alert-oncall-team-locked"]').exists()).toBe(false);
    });

    it("shows a kept team by name with the lock, and fetches nothing", async () => {
      const host = mountDescendant();
      await seedTeam(host, "tm_sre", { tm_sre: "Platform SRE" });

      expect(host.find('[data-test="alert-oncall-team-select"]').exists()).toBe(true);
      expect(host.find('[data-test="alert-oncall-team-locked"]').exists()).toBe(true);
      expect(options(host)).toEqual([{ label: "Platform SRE", value: "tm_sre" }]);
      expect(listTeamsMock).not.toHaveBeenCalled();
    });

    it("falls back to a generic label when the name is unknown", async () => {
      const host = mountDescendant();
      await seedTeam(host, "tm_gone");
      expect(options(host)).toEqual([{ label: "Locked team", value: "tm_gone" }]);
    });

    it("stays hidden with no team, and hides once the team is cleared", async () => {
      const host = mountDescendant();
      await flushPromises();
      expect(host.find('[data-test="alert-oncall-team-select"]').exists()).toBe(false);

      await seedTeam(host, "tm_sre");
      expect(host.find('[data-test="alert-oncall-team-select"]').exists()).toBe(true);

      await seedTeam(host, "");
      expect(host.find('[data-test="alert-oncall-team-select"]').exists()).toBe(false);
    });
  });

  // S14: an unset priority still pages, at P2, and the field says so while on-call is on.
  it("says an unset priority pages as P2 only while on-call is on", async () => {
    const placeholder = (host: any) =>
      host
        .findAllComponents({ name: "OFormSelect" })
        .find((select: any) => select.props("name") === "priority")
        .props("placeholder");

    setOnCall(true);
    expect(placeholder(mountDescendant())).toBe("Not set (pages as P2)");

    setOnCall(false);
    expect(placeholder(mountDescendant())).toBe("Unset");
  });

  // A team list that fails to load must not block saving an alert — the field
  // is optional and ownership routing still applies.
  it("leaves the picker empty when the team lookup fails", async () => {
    setOnCall(true);
    listTeamsMock.mockRejectedValueOnce(new Error("boom"));

    const host = mountDescendant();
    await flushPromises();

    expect(host.find('[data-test="alert-oncall-team-select"]').exists()).toBe(true);
    expect(host.findComponent({ name: "Step6Advanced" }).vm.oncallTeamOptions).toEqual([]);
  });
});

// The sectioned editor: tiers decide which rows show, the section slots decide where.
describe("Advanced — in the sectioned editor", () => {
  const slot = () => document.body.appendChild(document.createElement("div"));
  const mountSectioned = (values: Record<string, unknown> = {}, reveal: AlertSettingId[] = []) => {
    const targets = { advancedOncall: slot(), advancedDetails: slot() };
    const advanced = {
      template: slot(),
      rowTemplate: slot(),
      variables: slot(),
    };
    const defaultValues = {
      template: "",
      context_attributes: [],
      description: "",
      row_template: "",
      row_template_type: "String",
      ...values,
    };
    const Host = defineComponent({
      components: { OForm, Advanced },
      setup() {
        const tiers = useAlertSettingTiers({
          available: () => true,
          isSet: (id) => tierIsSet(id, { form: defaultValues, anomaly: null }),
          showAll: ref(false),
        });
        reveal.forEach(tiers.reveal);
        for (const [id, el] of Object.entries(advanced))
          tiers.setAdvancedSlot(id as AlertSettingId, el);
        provide(ALERT_SETTING_TIERS_KEY, tiers);
        return { schema: createAdvancedSchema(), defaultValues, targets };
      },
      template: `<OForm :schema="schema" :default-values="defaultValues" @submit="() => {}">
        <Advanced :section-targets="targets" />
      </OForm>`,
    });
    const host = mount(Host, { ...globalCfg, attachTo: document.body });
    const has = (target: HTMLElement, dt: string) => !!target.querySelector(`[data-test="${dt}"]`);
    return { host, targets, advanced, has };
  };

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("row template and the template's refresh sit in their Advanced tab slots", () => {
    const { host, targets, advanced, has } = mountSectioned({}, ["template", "rowTemplate"]);
    expect(has(advanced.rowTemplate, "add-alert-row-input-textarea")).toBe(true);
    expect(has(targets.advancedDetails, "add-alert-row-input-textarea")).toBe(false);
    (
      advanced.template.querySelector('[data-test="advanced-template-refresh-btn"]') as HTMLElement
    ).click();
    expect(host.findComponent(Advanced).emitted("refresh:templates")).toHaveLength(1);
  });

  it("the message rows always show on the Advanced tab, none behind a link", () => {
    const { advanced, has } = mountSectioned();
    expect(has(advanced.rowTemplate, "add-alert-row-input-textarea")).toBe(true);
    expect(has(advanced.template, "advanced-template-override-select")).toBe(true);
    expect(has(advanced.variables, "advanced-variables-info-btn")).toBe(true);
  });

  it("description always shows and grows on focus", async () => {
    const { host, targets } = mountSectioned();
    const box = () => targets.advancedDetails.querySelector("textarea") as HTMLTextAreaElement;
    box().value = "page the payments team";
    box().dispatchEvent(new Event("input"));
    await flushPromises();
    expect(hostForm(host).state.values.description).toBe("page the payments team");
    expect(box().rows).toBe(3);
    box().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await nextTick();
    expect(box().rows).toBeGreaterThan(3);
  });

  it.each([
    ["alert-tags-input", {}, true],
    ["alert-tags-input", { tags: ["a"] }, true],
    ["alert-priority-select", {}, true],
    ["alert-priority-select", { priority: 2 }, true],
  ])("%s with %o shows: %s (Advanced rows always render)", (dt, values, shown) => {
    const { host } = mountSectioned(values);
    expect(host.find(`[data-test="${dt}"]`).exists()).toBe(shown);
  });
});

describe("Advanced — runbook URL", () => {
  it("writes the link into the PARENT form", async () => {
    const host = mountDescendant();

    await host
      .find('[data-test="alert-runbook-url-input"] input')
      .setValue("https://wiki.example.com/rb");
    await flushPromises();

    expect(hostForm(host).state.values.runbook_url).toBe("https://wiki.example.com/rb");
  });

  it("sits directly after the description", () => {
    const host = mountDescendant();
    const row = host.find('[data-test="add-alert-runbook-url-row"]').element;

    expect(
      row.previousElementSibling?.querySelector('textarea[aria-label="Description"]'),
    ).not.toBeNull();
  });

  it("checks the link when the field is left, then clears the message as it is fixed", async () => {
    const host = mountDescendant();
    const input = host.find('[data-test="alert-runbook-url-input"] input');
    const message = () => host.find('[data-test="alert-runbook-url-input"]').text();
    const schemeError = i18n.global.t("alerts.validation.runbookUrlScheme");

    await input.setValue("wiki.example.com/rb");
    await flushPromises();
    expect(message()).not.toContain(schemeError);

    await input.trigger("blur");
    await flushPromises();
    expect(message()).toContain(schemeError);
    expect(hostForm(host).getFieldMeta("runbook_url").errors.length).toBeGreaterThan(0);

    await input.setValue("https://wiki.example.com/rb");
    await flushPromises();
    expect(message()).not.toContain(schemeError);
    expect(hostForm(host).getFieldMeta("runbook_url").errors).toEqual([]);

    await input.setValue("https://wiki example.com");
    await flushPromises();
    expect(message()).toContain(i18n.global.t("alerts.validation.runbookUrlWhitespace"));
  });

  it("is absent on a composite alert, which stores no runbook", async () => {
    const host = mountDescendant();
    hostForm(host).setFieldValue("is_real_time", "composite");
    await flushPromises();

    expect(host.find('[data-test="alert-runbook-url-input"]').exists()).toBe(false);
  });
});
