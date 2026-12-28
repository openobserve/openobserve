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
import QuickMuteDialog from "@/components/alerts/downtimes/QuickMuteDialog.vue";
import i18n from "@/locales";
import type { IncidentWithAlerts } from "@/services/incidents";
import router from "@/test/unit/helpers/router";
import store from "@/test/unit/helpers/store";
import { copyToClipboard } from "@/utils/clipboard";
import IncidentMoreMenu from "./IncidentMoreMenu.vue";
import IncidentStatusUpdateDialog from "./IncidentStatusUpdateDialog.vue";
import { byTest, firingFixture, incidentFixture, rcaFixture } from "./incidentHeader.fixtures";

const { downtimes } = vi.hoisted(() => ({ downtimes: { value: true } }));
vi.mock("@/composables/downtimes/useDowntimesEnabled", async () => {
  const { computed } = await import("vue");
  return { useDowntimesEnabled: () => computed(() => downtimes.value) };
});
vi.mock("@/utils/clipboard", () => ({ copyToClipboard: vi.fn() }));

describe("IncidentMoreMenu", () => {
  let wrapper: VueWrapper;

  const openMenu = async (incident: Partial<IncidentWithAlerts> = {}, props = {}) => {
    wrapper = mount(IncidentMoreMenu, {
      props: {
        orgId: "default",
        incident: incidentFixture(incident),
        updating: false,
        ...props,
      },
      global: {
        plugins: [i18n, store, router],
        stubs: { QuickMuteDialog: true, IncidentStatusUpdateDialog: true },
      },
      attachTo: document.body,
    });
    await wrapper.find('[data-test="incident-more-btn"]').trigger("click");
    await flushPromises();
  };
  const pick = async (test: string) => {
    byTest(test)!.click();
    await flushPromises();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    downtimes.value = true;
    store.state.zoConfig.incidents_rca_enabled = true;
  });
  afterEach(() => {
    wrapper.unmount();
    document.body.innerHTML = "";
    delete store.state.zoConfig.incidents_rca_enabled;
  });

  it("copies a link that opens this incident in this organization", async () => {
    await openMenu();
    await pick("incident-more-copy-link");
    const url = new URL(vi.mocked(copyToClipboard).mock.calls[0][0]);
    expect(url.origin).toBe(window.location.origin);
    expect(url.pathname).toMatch(/\/incidents\/inc-1$/);
    expect(url.searchParams.get("org_identifier")).toBe("default");
  });

  it("copies the id", async () => {
    await openMenu();
    await pick("incident-more-copy-id");
    expect(vi.mocked(copyToClipboard).mock.calls[0][0]).toBe("inc-1");
  });

  it("opens the status update and passes on that it was posted", async () => {
    await openMenu();
    await pick("incident-more-status-update");
    const dialog = wrapper.findComponent(IncidentStatusUpdateDialog);
    expect(dialog.props("open")).toBe(true);
    dialog.vm.$emit("posted");
    expect(wrapper.emitted("changed")).toHaveLength(1);
  });

  it("mutes this firing's group when the alert keeps groups", async () => {
    await openMenu({
      triggers: [firingFixture({ group_key: "k1", labels: { pod: "a" } })],
      alerts: [{ id: "a1", name: "pod_oom_killed", folder_id: "ops" }],
    });
    expect(byTest("incident-more-mute")!.textContent).toContain("on ledger-operator");
    expect(byTest("incident-more-mute")!.textContent).toContain("for this group");
    await pick("incident-more-mute");
    const dialog = wrapper.findComponent(QuickMuteDialog);
    expect(dialog.props("open")).toBe(true);
    expect(dialog.props("alert")).toMatchObject({ alertId: "a1", folderId: "ops", groupKey: "k1" });
    expect(dialog.props("selection")).toEqual([{ module: "alerts", ids: ["a1"] }]);
  });

  it("says when a mute takes the whole alert", async () => {
    await openMenu({ triggers: [firingFixture()] });
    const text = byTest("incident-more-mute")!.textContent;
    expect(text).toContain("Mutes the whole alert");
    expect(text).not.toContain("ledger-operator");
  });

  it("asks which alert to mute when there are several", async () => {
    await openMenu({
      triggers: [firingFixture(), firingFixture({ alert_id: "a2", alert_name: "crash" })],
    });
    await pick("incident-more-mute");
    await vi.waitFor(() => expect(byTest("incident-more-mute-a2")).not.toBeNull());
    await pick("incident-more-mute-a2");
    expect(wrapper.findComponent(QuickMuteDialog).props("alert")).toMatchObject({ alertId: "a2" });
  });

  it("offers no mute without downtimes, or without an alert of this organization", async () => {
    downtimes.value = false;
    await openMenu({ triggers: [firingFixture()] });
    expect(byTest("incident-more-mute")).toBeNull();
    expect(wrapper.findComponent(QuickMuteDialog).exists()).toBe(false);
    wrapper.unmount();

    downtimes.value = true;
    await openMenu({ triggers: [firingFixture({ alert_kind: "external" })] });
    expect(byTest("incident-more-mute")).toBeNull();
  });

  it("starts an analysis, or another one, but not while one runs", async () => {
    await openMenu();
    expect(byTest("incident-more-analyze")!.textContent).toContain("Run AI analysis");
    expect(byTest("incident-more-analyze")!.textContent).not.toContain("again");
    await pick("incident-more-analyze");
    expect(wrapper.emitted("reanalyze")).toHaveLength(1);
    wrapper.unmount();

    await openMenu({ rca: rcaFixture() });
    expect(byTest("incident-more-analyze")!.textContent).toContain("again");
    wrapper.unmount();

    await openMenu({ rca: rcaFixture({ state: "running", stale: false }) });
    expect(byTest("incident-more-analyze")!.getAttribute("aria-disabled")).toBe("true");
    await pick("incident-more-analyze");
    expect(wrapper.emitted("reanalyze")).toBeUndefined();
  });

  it("leaves a case's analysis to the case", async () => {
    await openMenu({}, { fromCase: true });
    expect(byTest("incident-more-copy-link")).not.toBeNull();
    expect(byTest("incident-more-analyze")).toBeNull();
  });

  it("has no analysis item where AI is off", async () => {
    store.state.zoConfig.incidents_rca_enabled = false;
    await openMenu();
    expect(byTest("incident-more-analyze")).toBeNull();
  });

  it("offers unacknowledge only on an acknowledged incident", async () => {
    await openMenu();
    expect(byTest("incident-more-unacknowledge")).toBeNull();
    wrapper.unmount();

    await openMenu({ status: "acknowledged" });
    await pick("incident-more-unacknowledge");
    expect(wrapper.emitted("unacknowledge")).toHaveLength(1);
  });

  it("takes the triage action when the header has no room for it", async () => {
    await openMenu();
    expect(byTest("incident-more-triage")).toBeNull();
    wrapper.unmount();

    await openMenu({}, { triageLabel: "Triage with AutoResolve" });
    await pick("incident-more-triage");
    expect(wrapper.emitted("triage")).toHaveLength(1);
  });
});
