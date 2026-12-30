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

import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import i18n from "@/locales";
import type { Incident } from "@/services/incidents";
import { dropdownStubs } from "@/test/unit/helpers/dropdownStubs";
import router from "@/test/unit/helpers/router";
import store from "@/test/unit/helpers/store";

const { mobile } = vi.hoisted(() => ({ mobile: { value: false } }));
vi.mock("@/composables/useBreakpoint", async () => {
  const { computed } = await import("vue");
  return { default: () => ({ isMobile: computed(() => mobile.value) }) };
});

import IncidentCalibrationCell from "./IncidentCalibrationCell.vue";
import IncidentDimensionsCell from "./IncidentDimensionsCell.vue";
import IncidentFiringsCell from "./IncidentFiringsCell.vue";
import IncidentRowActions from "./IncidentRowActions.vue";
import IncidentTitleCell from "./IncidentTitleCell.vue";
import IncidentTwoLineCell from "./IncidentTwoLineCell.vue";

const now = Date.UTC(2026, 11, 20, 12);
const HOUR_US = 3_600_000_000;
const incident = (over: Partial<Incident> = {}) =>
  ({
    id: "1",
    status: "open",
    severity: "P1",
    title: "pod_oom_killed",
    alert_count: 11,
    created_at: now * 1000 - 20 * HOUR_US,
    last_alert_at: now * 1000 - 2 * HOUR_US,
    ...over,
  }) as Incident;

const global = {
  plugins: [i18n, store, router],
  stubs: {
    OTooltip: {
      props: ["content"],
      template: '<span data-test="o-tooltip">{{ content }}<slot name="content" /></span>',
    },
  },
};
const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();

beforeEach(() => {
  mobile.value = false;
});

describe("IncidentTitleCell", () => {
  const mountCell = (over: Partial<Incident> = {}, props: object = {}) =>
    mount(IncidentTitleCell, {
      props: {
        incident: incident(over),
        to: "/incident-link",
        now,
        noisy: null,
        muted: null,
        ...props,
      },
      global,
    });

  it("links the title and names the target", () => {
    const wrapper = mountCell({ group_values: { k8s_node_name: "node-7f3a", cluster: "eu" } });

    expect(wrapper.get('[data-test="incident-list-title-link"]').attributes("href")).toContain(
      "incident-link",
    );
    expect(wrapper.get('[data-test="incident-target"]').text()).toContain("node-7f3a");
  });

  it("says how often it came back, unless the view has a column for it", () => {
    const repeat = { count: 3, position: 3, since: now * 1000 - 720 * HOUR_US, last_cause: null };
    const values = { group_values: { node: "a" }, repeat };

    expect(mountCell(values).get('[data-test="incident-list-repeat"]').text()).toContain(
      "3rd time on this node",
    );
    expect(
      mountCell(values, { hideRepeat: true }).find('[data-test="incident-list-repeat"]').exists(),
    ).toBe(false);
  });

  it("says an incident came from an on-call page instead of how often it came back", () => {
    const repeat = { count: 1, position: 1, since: now * 1000 - 720 * HOUR_US, last_cause: null };
    const group_values = { oncall_response_id: "r1" };
    const wrapper = mountCell({ group_values, alert_count: 1, repeat });

    expect(wrapper.get('[data-test="incident-list-from-page"]').text()).toBe(
      "Created from an on-call page · 1 alert linked",
    );
    expect(wrapper.find('[data-test="incident-list-repeat"]').exists()).toBe(false);
  });

  it("tags a noisy alert with calibration's reason", () => {
    const noisy = { alertId: "a", alertName: "A", patterns: [] };
    const tag = mountCell({}, { noisy }).get('[data-test="incident-list-noisy"]');
    expect(squeeze(tag.text())).toContain("From Alert calibration:");
  });
});

describe("IncidentTwoLineCell", () => {
  it("leaves the second line out when there is none", () => {
    const wrapper = mount(IncidentTwoLineCell, {
      props: { cell: { primary: "No owner", muted: true } as never },
      global,
    });
    expect(wrapper.text()).toBe("No owner");
  });
});

describe("IncidentFiringsCell", () => {
  const mountCell = (mode: "full" | "count" | "last", over: Partial<Incident> = {}) =>
    mount(IncidentFiringsCell, {
      props: { incident: incident(over), now, mode },
      global: {
        ...global,
        stubs: {
          ...global.stubs,
          OPopover: { template: '<div><slot name="trigger" /><slot /></div>' },
        },
      },
    });

  /** Each time is a piece of its own, so a narrow column wraps between them. */
  const lines = (wrapper: ReturnType<typeof mountCell>) =>
    wrapper
      .findAll('[data-test="incident-firings-detail"] > span:not([data-test="o-tooltip"])')
      .map((line) => line.text());

  it("lists every alert and its count behind the number", () => {
    const wrapper = mountCell("full", {
      alert_groups: [
        { alert_id: "a", alert_name: "oom", count: 9 },
        { alert_id: "b", alert_name: "crashloop", count: 2 },
      ],
    });

    expect(wrapper.get('[data-test="incident-firings-btn"]').text()).toBe("11 firings");
    expect(squeeze(wrapper.get('[data-test="incident-alert-group-list"]').text())).toBe(
      "oom×9crashloop×2",
    );
    expect(lines(wrapper)).toEqual([expect.stringMatching(/^last .*ago$/), "open 20 h"]);
  });

  it("a resolved incident says when, or nothing when that is not recorded", () => {
    const detail = (over: Partial<Incident>) =>
      lines(mountCell("full", { status: "resolved", ...over }));

    expect(detail({ resolved_at: now * 1000 - HOUR_US })[1]).toMatch(/^resolved .*ago$/);
    expect(detail({})).toEqual([expect.stringMatching(/^last .*ago$/)]);
  });

  it("can show the number or the last firing alone", () => {
    expect(squeeze(mountCell("count").text())).toBe("11 firings");
    expect(mountCell("last").text()).not.toContain("firings");
  });
});

describe("IncidentDimensionsCell", () => {
  const mountCell = (group_values: Record<string, string>, over: Partial<Incident> = {}) => {
    const wrapper = mount(IncidentDimensionsCell, {
      props: { incident: incident({ group_values, ...over }) },
      global,
    });
    return {
      wrapper,
      keys: wrapper.findAllComponents(ODimensionChip).map((chip) => chip.props("dimKey")),
      more: wrapper.find('[data-test="incident-dimensions-more"]'),
    };
  };

  it("a finding's chips read what and name, in words", () => {
    const { wrapper, keys, more } = mountCell({
      env: "prod",
      stream_type: "logs",
      stream_name: "checkout",
      autoobserve_finding: "stream_silence",
    });

    expect(keys).toEqual(["autoobserve_finding", "stream_name"]);
    expect(more.get("[aria-hidden]").text()).toBe("+2");
    expect(more.get(".sr-only").text()).toBe("+2 more");
    expect(more.get('[data-test="o-tooltip"]').text().replace(/\s+/g, "")).toMatch(/env=prod$/);
    expect(wrapper.text()).toContain("Stopped sending data");
    expect(wrapper.html()).not.toMatch(/stream_silence/);
  });

  it("another incident keeps the alphabetical chips and has no count when all fit", () => {
    const { keys, more } = mountCell({ env: "prod", cluster: "eu" });
    expect(keys).toEqual(["cluster", "env"]);
    expect(more.exists()).toBe(false);
  });

  it("shows a service by its display name and other labels as they are", () => {
    const { wrapper } = mountCell(
      { service: "svc-1", "k8s-namespace": "prod" },
      { group_values_display: { service: "Checkout" } },
    );
    const chip = wrapper.get('[data-test="incident-list-service-chip"]');
    expect(chip.text()).toContain("Checkout");
    expect(wrapper.text()).toContain("prod");
  });

  it("says when there are none", () => {
    expect(mountCell({}).wrapper.text()).toBe("No dimensions available");
  });
});

describe("IncidentCalibrationCell", () => {
  const mountCell = (props: object) =>
    mount(IncidentCalibrationCell, {
      props: { org: "default", noisy: null, state: "ready", ...props } as never,
      global: {
        ...global,
        stubs: { ...global.stubs, RouterLink: { template: "<a><slot /></a>" } },
      },
    });

  it("offers to tune a noisy alert", () => {
    const wrapper = mountCell({ noisy: { alertId: "a", alertName: "A", patterns: [] } });
    expect(wrapper.get('[data-test="incident-tune-alert"]').text()).toBe("Tune the alert");
  });

  it.each([
    ["ready", "No finding"],
    ["no-run", "Not checked yet"],
    ["failed", "Could not be read"],
  ])("tells %s apart", (state, text) => {
    expect(mountCell({ state }).text()).toContain(text);
  });
});

describe("IncidentRowActions", () => {
  const mountActions = (status: Incident["status"], autoResolve = false) =>
    mount(IncidentRowActions, {
      props: { status, autoResolve },
      global: { ...global, stubs: { ...global.stubs, ...dropdownStubs } },
    });
  const buttons = (wrapper: ReturnType<typeof mountActions>) =>
    wrapper.findAll("button").map((button) => button.attributes("data-test"));

  it.each([
    ["open", ["incident-ack-btn", "incident-resolve-btn"]],
    ["acknowledged", ["incident-resolve-btn"]],
    ["resolved", ["incident-reopen-btn"]],
  ] as const)("a %s incident offers %o", (status, expected) => {
    expect(buttons(mountActions(status))).toEqual(expected);
  });

  it("runs the action without opening the row", async () => {
    const onRow = vi.fn();
    const wrapper = mountActions("open", true);
    wrapper.element.addEventListener("click", onRow);
    await wrapper.get('[data-test="incident-ack-btn"]').trigger("click");
    await wrapper.get('[data-test="incident-autoresolve-triage-btn"]').trigger("click");

    expect(wrapper.emitted("acknowledge")).toHaveLength(1);
    expect(wrapper.emitted("triage")).toHaveLength(1);
    expect(onRow).not.toHaveBeenCalled();
  });

  it("is one menu with the same actions on a phone", async () => {
    mobile.value = true;
    const wrapper = mountActions("open", true);
    await flushPromises();

    expect(buttons(wrapper)).toEqual([
      "incident-row-more-actions",
      "incident-ack-btn-menu",
      "incident-resolve-btn-menu",
      "incident-autoresolve-triage-btn-menu",
    ]);
    await wrapper.get('[data-test="incident-resolve-btn-menu"]').trigger("click");
    expect(wrapper.emitted("resolve")).toHaveLength(1);
  });
});
