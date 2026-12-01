import { mount } from "@vue/test-utils";
import { computed } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { expect, it, vi } from "vitest";
import { useIncidentBack } from "@/composables/incidents/useIncidentBack";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import type { IncidentWithAlerts } from "@/services/incidents";
import IncidentContextStrip from "./IncidentContextStrip.vue";

vi.mock("@/composables/incidents/useIncidentBack", () => ({ useIncidentBack: vi.fn() }));

const at = 1_700_000_000_000_000;
const incident: IncidentWithAlerts = {
  id: "incident-1",
  number: 2481,
  org_id: "test-org",
  title: "Checkout errors",
  status: "open",
  phase: "open",
  severity: "P2",
  first_alert_at: at,
  last_alert_at: at,
  created_at: at,
  updated_at: at,
  alert_count: 1,
  alerts: [],
  triggers: [],
  rca: null,
  group_values: {
    service: "checkout_service",
    env: "prod",
    region: "us-east-1",
    cluster: "main",
    zone: "a",
    version: "4.1",
  },
  group_values_display: { service: "Checkout API" },
};

it.each(["logs", "traces"] as const)(
  "shows up to four read-only incident dimensions in %s",
  async (page) => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: `/${page}`, component: { render: () => null } }],
    });
    await router.push(`/${page}?incident=${incident.id}`);
    vi.mocked(useIncidentBack).mockReturnValue({
      incident: computed(() => incident),
      original: computed(() => undefined),
      mode: computed(() => "original" as const),
      back: computed(() => `/incidents/${incident.id}`),
      selectWindow: () => undefined,
    });
    const wrapper = mount(IncidentContextStrip, { props: { page }, global: { plugins: [router] } });
    try {
      const chips = wrapper.findAllComponents(ODimensionChip);
      expect(chips.map((chip) => [chip.props("dimKey"), chip.props("value")])).toEqual([
        ["service", "Checkout API"],
        ["env", "prod"],
        ["region", "us-east-1"],
        ["cluster", "main"],
      ]);
      expect(chips.every((chip) => !chip.props("removable"))).toBe(true);
      expect(wrapper.text()).toMatch(/Checkout errors.*Checkout API.*\+2/s);
    } finally {
      wrapper.unmount();
    }
  },
);
