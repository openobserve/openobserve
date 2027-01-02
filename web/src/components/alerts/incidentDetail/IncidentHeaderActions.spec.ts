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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { toast } from "@/lib/feedback/Toast/useToast";
import i18n from "@/locales";
import type { IncidentWithAlerts } from "@/services/incidents";
import router from "@/test/unit/helpers/router";
import store from "@/test/unit/helpers/store";
import { byTest, incidentFixture, rcaFixture } from "./header/incidentHeader.fixtures";
import IncidentMoreMenu from "./header/IncidentMoreMenu.vue";
import IncidentOwnerPicker from "./header/IncidentOwnerPicker.vue";
import IncidentResolveDialog from "./header/IncidentResolveDialog.vue";
import IncidentHeaderActions from "./IncidentHeaderActions.vue";

const { screen } = vi.hoisted(() => ({ screen: { mobile: false, wide: true } }));
vi.mock("@/composables/useBreakpoint", async () => {
  const { computed } = await import("vue");
  return {
    default: () => ({
      isMobile: computed(() => screen.mobile),
      xl2Up: computed(() => screen.wide),
    }),
  };
});
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));

describe("IncidentHeaderActions", () => {
  let wrapper: VueWrapper;
  const mountActions = (incident: Partial<IncidentWithAlerts> = {}, props = {}) => {
    wrapper = mount(IncidentHeaderActions, {
      props: {
        orgId: "default",
        incident: incidentFixture(incident),
        updating: false,
        threadOpen: false,
        canTriage: true,
        triageRunLive: false,
        ...props,
      },
      global: {
        plugins: [i18n, store, router],
        stubs: { IncidentResolveDialog: true, IncidentMoreMenu: true, IncidentOwnerPicker: true },
      },
      attachTo: document.body,
    });
  };
  const click = async (test: string) => {
    byTest(test)!.click();
    await flushPromises();
  };
  /** The buttons a screen reader finds under this exact name. */
  const named = (name: string) =>
    wrapper
      .findAll("button")
      .filter((b) => (b.attributes("aria-label") ?? b.text().trim()) === name);
  const dialog = () => wrapper.findComponent(IncidentResolveDialog);

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(screen, { mobile: false, wide: true });
  });
  afterEach(() => wrapper.unmount());

  it.each([
    ["open", 1, 1, 0],
    ["acknowledged", 0, 1, 0],
    ["resolved", 0, 0, 1],
  ] as const)("shows each action once when %s", (status, acknowledge, resolve, reopen) => {
    mountActions({ status });
    expect(named("Acknowledge")).toHaveLength(acknowledge);
    expect(named("Resolve")).toHaveLength(resolve);
    expect(named("Reopen")).toHaveLength(reopen);
    expect(wrapper.findComponent(IncidentOwnerPicker).exists()).toBe(status !== "resolved");
    expect(!!byTest("incident-autoresolve-triage")).toBe(status !== "resolved");
  });

  it("asks for a cause before it resolves", async () => {
    mountActions({ rca: rcaFixture() });
    await click("incident-detail-resolve");
    expect(wrapper.emitted("resolve")).toBeUndefined();
    expect(dialog().props()).toMatchObject({
      open: true,
      isSecurityCase: false,
      suggestedCause: "A new image uses more memory than its limit.",
    });
    dialog().vm.$emit("resolve", { cause: "genuine_defect" });
    expect(wrapper.emitted("resolve")).toEqual([[{ cause: "genuine_defect" }]]);
  });

  it("keeps the dialog until the incident is resolved, so a refusal loses nothing", async () => {
    mountActions();
    await click("incident-detail-resolve");
    dialog().vm.$emit("resolve", { cause: "genuine_defect" });
    await wrapper.setProps({ updating: true });
    expect(dialog().props("submitting")).toBe(true);
    await wrapper.setProps({ updating: false });
    expect(dialog().props("open")).toBe(true);

    await wrapper.setProps({ incident: incidentFixture({ status: "resolved" }) });
    expect(dialog().props("open")).toBe(false);
    expect(toast).not.toHaveBeenCalled();
  });

  it.each([
    ["zoe@example.com", "zoe already resolved"],
    ["system@openobserve.ai", "already resolved"],
  ])("says so when it was resolved meanwhile by %s", async (resolvedBy, text) => {
    mountActions();
    await click("incident-detail-resolve");
    await wrapper.setProps({
      incident: incidentFixture({ status: "resolved", resolved_by: resolvedBy }),
    });
    expect(dialog().props("open")).toBe(false);
    expect(String(vi.mocked(toast).mock.lastCall![0].message)).toContain(text);
  });

  it("closes the dialog when the page moves to another incident", async () => {
    mountActions();
    await click("incident-detail-resolve");
    await wrapper.setProps({ incident: incidentFixture({ id: "inc-2", status: "resolved" }) });
    expect(dialog().props("open")).toBe(false);
    expect(toast).not.toHaveBeenCalled();
  });

  it("opens a security case on its own page", async () => {
    const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
    mountActions({ related_cases: [] });
    await click("incident-detail-resolve");
    expect(dialog().props("isSecurityCase")).toBe(true);
    dialog().vm.$emit("open-case");
    expect(push).toHaveBeenCalledWith({
      name: "securityCases",
      query: { org_identifier: "default", case: "inc-1" },
    });
    push.mockRestore();
  });

  it("shows the thread toggle and its state only where there is a thread", async () => {
    mountActions();
    expect(byTest("incident-thread-toggle")).toBeNull();
    await wrapper.setProps({ fromCase: true });
    expect(byTest("incident-thread-toggle")).not.toBeNull();
    await wrapper.setProps({ fromCase: false });
    await wrapper.setProps({ incident: incidentFixture({ rca: rcaFixture() }), threadOpen: true });
    const toggle = byTest("incident-thread-toggle")!;
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe("Close the investigation thread");
    await click("incident-thread-toggle");
    expect(wrapper.emitted("toggle-thread")).toHaveLength(1);
  });

  it("shortens the triage button, but not its name, on a narrower screen", () => {
    screen.wide = false;
    mountActions();
    const button = byTest("incident-autoresolve-triage")!;
    expect(button.textContent!.trim()).toBe("AutoResolve");
    expect(button.getAttribute("aria-label")).toBe("Triage with AutoResolve");
  });

  it("opens the live run, and moves into the menu on a phone", () => {
    screen.mobile = true;
    mountActions({}, { triageRunLive: true });
    expect(byTest("incident-autoresolve-triage")).toBeNull();
    const menu = wrapper.findComponent(IncidentMoreMenu);
    expect(menu.props("triageLabel")).toBe("View AutoResolve run");
    menu.vm.$emit("triage");
    expect(wrapper.emitted("triage")).toHaveLength(1);
  });

  it("passes the page what its parts ask for", async () => {
    mountActions({ assigned_to: "zoe@example.com" });
    const picker = wrapper.findComponent(IncidentOwnerPicker);
    expect(picker.props("owner")).toBe("zoe@example.com");
    picker.vm.$emit("owner", "");
    const menu = wrapper.findComponent(IncidentMoreMenu);
    menu.vm.$emit("reanalyze");
    menu.vm.$emit("unacknowledge");
    menu.vm.$emit("changed");
    await click("incident-detail-acknowledge");
    await click("incident-autoresolve-triage");
    expect(wrapper.emitted()).toMatchObject({
      owner: [[""]],
      reanalyze: [[]],
      unacknowledge: [[]],
      changed: [[]],
      acknowledge: [[]],
      triage: [[]],
    });
  });
});
