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

// @vitest-environment jsdom
//
// Render tests for PrivateLocationDetail.vue — private location detail page.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import store from "@/test/unit/helpers/store";

const $t = (key: string) => key;

// ── Mock functions hoisted so vi.mock factories can reference them ────────
const { mockServiceGetLocation, mockServiceGetAgentSetup, mockRouterPush, mockSetApproval } =
  vi.hoisted(() => ({
    mockSetApproval: vi.fn().mockResolvedValue({}),
    mockServiceGetLocation: vi.fn().mockResolvedValue({
      data: {
        id: "loc-1",
        label: "US West Private",
        status: "online",
        live_agents: 2,
        agents_total: 3,
        monitors_count: 5,
        checks_per_min: 12,
        version: "1.2.3",
        pool: "default",
        last_seen_at: 1700000000000000,
        agents: [],
        checks: [],
      },
    }),
    mockServiceGetAgentSetup: vi.fn().mockResolvedValue({
      data: { install: "curl ...", token: "abc123" },
    }),
    mockRouterPush: vi.fn(),
  }));

// ── Module mocks ─────────────────────────────────────────────────────────
vi.mock("vue-i18n", () => ({
  useI18n: vi.fn(() => ({ t: $t })),
}));

vi.mock("vue-router", () => ({
  useRoute: () => ({
    params: { id: "loc-1" },
    query: {},
  }),
  useRouter: () => ({
    push: mockRouterPush,
    replace: vi.fn(),
  }),
}));

vi.mock("@/services/synthetics", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      getLocation: mockServiceGetLocation,
      getAgentSetup: mockServiceGetAgentSetup,
      setAgentScriptsApproval: mockSetApproval,
    },
  });
});

vi.mock("@/utils/synthetics/format", () => ({
  formatTimeAgoUs: vi.fn(() => "2 hours ago"),
  formatIntervalSecs: vi.fn(() => "5m"),
}));

vi.mock("@/lib/core/Badge/badgeGroups", () => ({
  resolveBadge: vi.fn(() => ({ variant: "success", label: "Passed" })),
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: vi.fn(() => vi.fn()),
}));

import PrivateLocationDetail from "./PrivateLocationDetail.vue";

// ── Stubs ────────────────────────────────────────────────────────────────
const baseStubs = {
  OTable: {
    // `emptyMessage` is surfaced as an attribute so tests can assert on the
    // message a table would show for no rows.
    template:
      '<div :data-test="$attrs[\'data-test\']" :data-empty-message="emptyMessage"><slot /></div>',
    props: [
      "data",
      "columns",
      "rowKey",
      "pagination",
      "pageSize",
      "showGlobalFilter",
      "emptyMessage",
    ],
    inheritAttrs: true,
  },
  OButton: {
    template: '<button :data-test="$attrs[\'data-test\']" :disabled="disabled"><slot /></button>',
    props: ["variant", "size", "iconLeft", "disabled", "loading", "title"],
    inheritAttrs: true,
  },
  OBadge: {
    template: '<span class="obadge-stub"><slot /></span>',
    props: ["variant", "size", "icon", "dot"],
  },
  OTag: {
    template: '<span class="otag-stub"><slot /></span>',
    props: ["size", "shape", "variant"],
  },
  OTooltip: {
    template: '<span class="otooltip-stub" :data-content="content"><slot /></span>',
    props: ["content"],
  },
  OIcon: {
    template: "<span />",
    props: ["name", "size"],
  },
  OEmptyState: {
    template: '<div :data-test="$attrs[\'data-test\']"><slot name="actions" /></div>',
    props: ["preset", "size", "title"],
    inheritAttrs: true,
  },
  AgentSetupDrawer: {
    template: '<div data-test="synthetics-private-location-agent-setup-drawer" />',
    props: [
      "open",
      "install",
      "locationName",
      "locationId",
      "agentName",
      "token",
      "org",
      "o2Url",
      "scriptUrl",
      "minRunnerVersion",
      "leaseDeadlineUs",
    ],
  },
};

function mountPage() {
  return mount(PrivateLocationDetail, {
    global: {
      plugins: [store],
      stubs: baseStubs,
    },
  });
}

describe("PrivateLocationDetail", () => {
  let wrapper: VueWrapper;
  // The page title carries a cut-off tooltip of its own, so pick the one wrapping the status badge.
  const statusBadgeTooltip = () =>
    wrapper.findAll(".otooltip-stub").find((tip) => tip.find(".obadge-stub").exists());

  const defaultDetail = {
    data: {
      id: "loc-1",
      label: "US West Private",
      status: "online",
      live_agents: 2,
      agents_total: 3,
      monitors_count: 5,
      checks_per_min: 12,
      version: "1.2.3",
      pool: "default",
      last_seen_at: 1700000000000000,
      agents: [],
      checks: [],
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockServiceGetLocation.mockResolvedValue(defaultDetail);
    mockServiceGetAgentSetup.mockResolvedValue({
      data: { install: "curl ...", token: "abc123" },
    });
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  describe("initial render", () => {
    it("should render the page shell", () => {
      wrapper = mountPage();
      expect(wrapper.exists()).toBe(true);
    });

    it("should render the status badge when detail is loaded", async () => {
      wrapper = mountPage();
      await flushPromises();

      expect(wrapper.find(".obadge-stub").exists()).toBe(true);
      expect(wrapper.find(".obadge-stub").text()).toBe("synthetics.privateLocations.status.online");
    });

    it("should render the copy setup command button", async () => {
      wrapper = mountPage();
      await flushPromises();

      expect(
        wrapper.find('[data-test="synthetics-private-location-detail-setup-btn"]').exists(),
      ).toBe(true);
    });

    it("should render the refresh button", async () => {
      wrapper = mountPage();
      await flushPromises();

      expect(
        wrapper.find('[data-test="synthetics-private-location-detail-refresh-btn"]').exists(),
      ).toBe(true);
    });
  });

  describe("data loading", () => {
    it("should call getLocation on mount with org identifier and route param id", async () => {
      wrapper = mountPage();
      await flushPromises();

      expect(mockServiceGetLocation).toHaveBeenCalledWith("default", "loc-1");
    });

    it("should render the detail summary strip after data loads", async () => {
      wrapper = mountPage();
      await flushPromises();

      expect(wrapper.text()).toContain("US West Private");
    });
  });

  /**
   * Agents register with one region and their rows never replicate, so this
   * page can load a location whose agents are alive in another region. It used
   * to render "Pending · 2/3 agents · no agents registered" from local data it
   * simply does not have.
   */
  describe("live status this region cannot see", () => {
    beforeEach(() => {
      mockServiceGetLocation.mockResolvedValue({
        data: {
          ...defaultDetail.data,
          status: "pending",
          live_status_unknown: true,
          live_agents: 0,
          agents_total: 0,
        },
      });
    });

    it("should badge the location unknown, with the reason attached", async () => {
      wrapper = mountPage();
      await flushPromises();

      const tooltip = statusBadgeTooltip()!;
      expect(tooltip.text()).toBe("synthetics.privateLocations.status.unknown");
      expect(tooltip.attributes("data-content")).toBe(
        "synthetics.privateLocations.status.unknownHint",
      );
    });

    it("should withhold the agent count instead of reporting zero", async () => {
      wrapper = mountPage();
      await flushPromises();

      expect(wrapper.text()).not.toContain("0/0");
      expect(wrapper.text()).toContain("—");
    });

    it("should not tell the user no agent has ever registered", async () => {
      wrapper = mountPage();
      await flushPromises();

      const agentsTable = wrapper.find('[data-test="synthetics-private-location-agents-table"]');
      expect(agentsTable.attributes("data-empty-message")).toBe(
        "synthetics.privateLocations.detail.agentsUnavailable",
      );
    });

    /** A server without super cluster never sends the flag. */
    it("should be unchanged when the flag is absent", async () => {
      mockServiceGetLocation.mockResolvedValue({
        data: { ...defaultDetail.data, status: "pending", live_agents: 0, agents_total: 0 },
      });
      wrapper = mountPage();
      await flushPromises();

      expect(statusBadgeTooltip()).toBeUndefined();
      expect(wrapper.find(".obadge-stub").text()).toBe(
        "synthetics.privateLocations.status.pending",
      );
      expect(wrapper.text()).toContain("0/0");
      expect(
        wrapper
          .find('[data-test="synthetics-private-location-agents-table"]')
          .attributes("data-empty-message"),
      ).toBe("synthetics.privateLocations.detail.noAgents");
    });
  });

  describe("empty state", () => {
    it("should render OEmptyState when detail is null", async () => {
      mockServiceGetLocation.mockResolvedValue({ data: null });
      wrapper = mountPage();
      await flushPromises();

      expect(wrapper.find('[data-test="synthetics-private-location-detail-empty"]').exists()).toBe(
        true,
      );
    });
  });

  describe("setup drawer", () => {
    it("forwards the enforced runner version and lease deadline to setup", async () => {
      const leaseDeadlineUs = Date.UTC(2026, 11, 3, 12) * 1000;
      mockServiceGetAgentSetup.mockResolvedValue({
        data: { min_runner_version: "2.0.0", lease_deadline_us: leaseDeadlineUs },
      });
      wrapper = mountPage();
      await flushPromises();
      await wrapper
        .get('[data-test="synthetics-private-location-detail-setup-btn"]')
        .trigger("click");
      await flushPromises();
      const setup = wrapper.findComponent(baseStubs.AgentSetupDrawer);
      expect(setup.props("minRunnerVersion")).toBe("2.0.0");
      expect(setup.props("leaseDeadlineUs")).toBe(leaseDeadlineUs);
    });

    it("should open setup drawer and fetch agent setup when copy setup button is clicked", async () => {
      wrapper = mountPage();
      await flushPromises();

      const setupBtn = wrapper.find('[data-test="synthetics-private-location-detail-setup-btn"]');
      await setupBtn.trigger("click");
      await flushPromises();

      expect(mockServiceGetAgentSetup).toHaveBeenCalled();
    });
  });

  describe("navigation", () => {
    it("should navigate to monitor results when openMonitor is called", async () => {
      wrapper = mountPage();
      await flushPromises();

      (wrapper.vm as any).openMonitor({ id: "check-123", name: "Test Check" });
      expect(mockRouterPush).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "synthetic-monitor-results",
          params: { id: "check-123" },
        }),
      );
    });
  });

  describe("load failures (UI-06)", () => {
    it("shows a retry state for a 500 and recovers on retry", async () => {
      mockServiceGetLocation.mockRejectedValueOnce({ response: { status: 500 } });
      wrapper = mountPage();
      await flushPromises();
      expect(wrapper.find('[data-test="synthetics-private-location-detail-error"]').exists()).toBe(
        true,
      );
      await wrapper
        .find('[data-test="synthetics-private-location-detail-retry-btn"]')
        .trigger("click");
      await flushPromises();
      expect(mockServiceGetLocation).toHaveBeenCalledTimes(2);
      expect(wrapper.find('[data-test="synthetics-private-location-detail-error"]').exists()).toBe(
        false,
      );
    });

    it("shows the retry state for a network error (no response)", async () => {
      mockServiceGetLocation.mockRejectedValueOnce(new Error("Network Error"));
      wrapper = mountPage();
      await flushPromises();
      expect(wrapper.find('[data-test="synthetics-private-location-detail-error"]').exists()).toBe(
        true,
      );
    });

    it("keeps the not-found state for a 404", async () => {
      mockServiceGetLocation.mockRejectedValueOnce({ response: { status: 404 } });
      wrapper = mountPage();
      await flushPromises();
      expect(wrapper.find('[data-test="synthetics-private-location-detail-error"]').exists()).toBe(
        false,
      );
      expect(wrapper.find('[data-test="synthetics-private-location-detail-empty"]').exists()).toBe(
        true,
      );
    });
  });
});

// ── Script approval column (AC 25, 35): rendered rows, not only the helpers ──
describe("PrivateLocationDetail script approval toggle", () => {
  const AgentsTableStub = {
    props: [
      "data",
      "columns",
      "rowKey",
      "pagination",
      "pageSize",
      "showGlobalFilter",
      "emptyMessage",
    ],
    template: `<div :data-test="$attrs['data-test']">
      <div v-for="row in data ?? []" :key="row.id"><slot name="cell-scripts" :row="row" /></div>
    </div>`,
  };
  const SwitchStub = {
    props: ["modelValue", "disabled"],
    emits: ["update:modelValue"],
    template: `<button v-bind="$attrs" :data-checked="String(!!modelValue)"
      @click="$emit('update:modelValue', !modelValue)" />`,
  };
  const agents = [
    { id: "a1", capabilities: { types: ["browser-script"] }, scripts_approved: false },
    { id: "a2", capabilities: { types: ["browser"] }, scripts_approved: true },
    { id: "a3", capabilities: { types: ["browser-script"] }, token_kind: "probe" },
  ];
  function mountWith(canApprove: boolean) {
    mockServiceGetLocation.mockResolvedValue({
      data: {
        id: "loc-1",
        label: "Private",
        status: "online",
        agents,
        checks: [],
        can_approve_scripts: canApprove,
      },
    });
    return mount(PrivateLocationDetail, {
      global: {
        plugins: [store],
        stubs: { ...baseStubs, OTable: AgentsTableStub, OSwitch: SwitchStub },
      },
    });
  }
  const toggle = (id: string) => `[data-test="synthetics-location-agent-scripts-approve-${id}"]`;
  const state = (id: string) => `[data-test="synthetics-location-agent-scripts-state-${id}"]`;

  beforeEach(() => vi.clearAllMocks());

  it("gives an admin a toggle per agent, except agents on a probe token", async () => {
    const w = mountWith(true);
    await flushPromises();
    expect(w.find(toggle("a1")).attributes("data-checked")).toBe("false");
    expect(w.find(toggle("a2")).attributes("data-checked")).toBe("true");
    expect(w.find(toggle("a3")).exists()).toBe(false);
    expect(w.find(state("a1")).text()).toBe("synthetics.script.agents.waiting");
    expect(w.find(state("a2")).text()).toBe("synthetics.script.agents.approved");
    w.unmount();
  });

  it("sends the approval for that agent when the admin turns it on", async () => {
    const w = mountWith(true);
    await flushPromises();
    await w.find(toggle("a1")).trigger("click");
    await flushPromises();
    expect(mockSetApproval).toHaveBeenCalledWith(expect.any(String), "loc-1", "a1", true);
    w.unmount();
  });

  it("shows a non-admin the state only, with no toggle", async () => {
    const w = mountWith(false);
    await flushPromises();
    expect(w.find(toggle("a1")).exists()).toBe(false);
    expect(w.find(state("a1")).text()).toBe("synthetics.script.agents.waiting");
    w.unmount();
  });
});
