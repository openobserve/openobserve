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

// The "Suppress When" row: where it renders per alert kind and build, and that it writes the form.

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent } from "vue";
import { createStore } from "vuex";
import { z } from "zod";
import i18n from "@/locales";
import config from "@/aws-exports";
import OForm from "@/lib/forms/Form/OForm.vue";
import { queryClient } from "@/composables/query/queryClient";
import {
  ALERT_SETTING_TIERS_KEY,
  useAlertSettingTiers,
} from "@/composables/alerts/useAlertSettingTiers";
import { ALERT_SUGGESTIONS_KEY } from "@/composables/alerts/useAlertSuggestions";
import AlertSettings from "./AlertSettings.vue";
import { ref, type Ref } from "vue";
import {
  ALERT_FORM_CONTEXT_KEY,
  type SuppressionServerState,
} from "@/components/alerts/alertFormContext";

vi.mock("vue-router", () => ({ useRouter: () => ({ resolve: () => ({ href: "" }) }) }));
vi.mock("@/services/alert_suppression.queries", async () => {
  const kit = await import("../suppression/suppressionTestKit");
  return {
    suppressionFunctionsQuery: (org: string) => ({
      queryKey: ["test", org, "suppression-functions"],
      queryFn: async () => kit.CATALOG,
    }),
    suppressionEvaluateMutation: () => ({ mutationFn: vi.fn() }),
  };
});

const SLOTS = [
  "settingsNotify",
  "settingsNotifyMore",
  "settingsNotifyOptional",
  "settingsHold",
  "conditionCooldown",
  "conditionFiring",
];
const original = { isEnterprise: config.isEnterprise, isCloud: config.isCloud };

afterEach(() => {
  config.isEnterprise = original.isEnterprise;
  config.isCloud = original.isCloud;
  document.body.innerHTML = "";
  queryClient.clear();
});

const mountSettings = async (
  isRealTime: string,
  enterprise: boolean,
  extra: { suppression?: unknown; server?: Ref<SuppressionServerState | null> } = {},
) => {
  config.isEnterprise = enterprise ? "true" : "false";
  config.isCloud = "false";
  const targets = Object.fromEntries(
    SLOTS.map((slot) => [slot, document.body.appendChild(document.createElement("div"))]),
  );
  const tiers = useAlertSettingTiers({ available: () => true, isSet: () => false });
  tiers.reveal("suppressWhen");
  const defaults = {
    id: "self",
    stream_type: "logs",
    trigger_condition: { silence: 10, period: 15, frequency: 5, frequency_type: "minutes" },
    destinations: [],
    creates_incident: false,
    suppression: extra.suppression ?? null,
  };
  const host = mount(
    defineComponent({
      components: { OForm, AlertSettings },
      setup: () => ({ schema: z.looseObject({}), defaults, targets, isRealTime }),
      template: `
        <OForm :schema="schema" :default-values="defaults" @submit="() => {}">
          <AlertSettings :form-data="defaults" :is-real-time="isRealTime" :section-targets="targets" />
        </OForm>`,
    }),
    {
      attachTo: document.body,
      global: {
        plugins: [
          createStore({
            state: { theme: "light", selectedOrganization: { identifier: "o" }, zoConfig: {} },
          }),
          i18n,
        ],
        provide: {
          [ALERT_SETTING_TIERS_KEY as symbol]: tiers,
          [ALERT_FORM_CONTEXT_KEY as symbol]: {
            goToSection: () => {},
            reveal: () => {},
            openSetting: vi.fn(async () => {}),
            suppressionServer: extra.server,
          },
          [ALERT_SUGGESTIONS_KEY as symbol]: {
            current: () => null,
            add: vi.fn(),
            notNow: vi.fn(),
            onApply: () => () => {},
          },
        },
      },
    },
  );
  await flushPromises();
  const form = () => (host.findComponent({ name: "OForm" }).vm as any).form;
  const inSlot = (slot: string, dataTest: string) =>
    targets[slot].querySelector(`[data-test="${dataTest}"]`) as HTMLElement | null;
  return { host, form, inSlot };
};

describe("AlertSettings — Suppress When", () => {
  it("a scheduled alert in an enterprise build gets the row after Suppress Repeats", async () => {
    const { inSlot, host } = await mountSettings("false", true);
    const row = inSlot("conditionFiring", "alert-suppress-when-row");
    expect(row?.textContent).toContain("Suppress When");
    expect(row?.textContent).toContain(
      "Skips the notification while another alert or a query explains it.",
    );
    host.unmount();
  });

  it("an OSS build renders no row at all", async () => {
    const { inSlot, host } = await mountSettings("false", false);
    expect(inSlot("conditionFiring", "alert-suppress-when-row")).toBeNull();
    expect(inSlot("settingsNotifyOptional", "alert-suppress-when-realtime-row")).toBeNull();
    host.unmount();
  });

  it("a real-time alert shows the row disabled, with the reason", async () => {
    const { inSlot, host } = await mountSettings("true", true);
    expect(inSlot("conditionFiring", "alert-suppress-when-row")).toBeNull();
    const row = inSlot("settingsNotifyOptional", "alert-suppress-when-realtime-row");
    expect(row?.textContent).toContain("Real-time alerts can't be suppressed");
    const buttons = row!.querySelectorAll("button");
    expect([...buttons].every((b) => b.disabled)).toBe(true);
    host.unmount();
  });

  it("a composite alert has no row", async () => {
    const { inSlot, host } = await mountSettings("composite", true);
    expect(inSlot("conditionFiring", "alert-suppress-when-row")).toBeNull();
    expect(inSlot("settingsNotifyOptional", "alert-suppress-when-realtime-row")).toBeNull();
    host.unmount();
  });

  it("Add condition writes the rule into the form", async () => {
    const { inSlot, form, host } = await mountSettings("false", true);
    (
      inSlot("conditionFiring", "alert-suppression-add-first-condition") as HTMLButtonElement
    ).click();
    await flushPromises();
    expect(form().state.values.suppression).toEqual({
      match: "any",
      items: [{ fn: "alert_firing", args: { alert_id: "" }, negate: false }],
      query: null,
      combine: "or",
    });
    host.unmount();
  });

  it("a refused save shows on the condition it names, until the rule changes", async () => {
    const rule = {
      match: "any",
      items: [{ fn: "alert_firing", args: { alert_id: "gone1" }, negate: false }],
      query: { sql: "SELECT 1 FROM x WHERE" },
      combine: "or",
    };
    const wire = {
      conditions: { match: "any", items: rule.items },
      query: rule.query,
      combine: "or",
    };
    const server = ref<SuppressionServerState | null>(null);
    const { inSlot, form, host } = await mountSettings("false", true, {
      suppression: rule,
      server,
    });
    server.value = {
      rule: JSON.stringify(wire),
      errors: {
        "suppression.items[0].args.alert_id": "This alert no longer exists." as any,
        "suppression.query.sql": "Query does not parse: x" as any,
      },
    };
    await flushPromises();
    const row = inSlot("conditionFiring", "alert-suppress-when-row")!;
    expect(row.querySelector('[data-test="alert-suppression-query-error"]')?.textContent).toContain(
      "Query does not parse: x",
    );
    expect(row.textContent).toContain("2 fields need fixing");
    form().setFieldValue("suppression", { ...rule, query: { sql: "SELECT 1 FROM x" } });
    await flushPromises();
    expect(row.querySelector('[data-test="alert-suppression-query-error"]')).toBeNull();
    host.unmount();
  });
});
