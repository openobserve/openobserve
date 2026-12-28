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
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { autoresolveRefusal, autoresolveSummary } from "@/test/unit/helpers/alertAutoResolve";
import { queryClient } from "@/composables/query/queryClient";
import AlertDestinationsField from "@/components/alerts/AlertDestinationsField.vue";

vi.mock("@/aws-exports", async (importOriginal) => {
  const actual = (await importOriginal<{ default: Record<string, unknown> }>()).default;
  return { default: { ...actual, isEnterprise: "true", isCloud: "false" } };
});
vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { getSummary: vi.fn() } });
});
const alerts = vi.hoisted(() => ({
  create_by_alert_id: vi.fn(),
  update_by_alert_id: vi.fn(),
  get_by_alert_id: vi.fn(),
}));
vi.mock("@/services/alerts", () => ({ default: alerts }));
vi.mock("@/services/alert_destination", () => ({
  default: { list: vi.fn().mockResolvedValue({ data: [{ name: "dest1" }] }) },
}));
const toast = vi.hoisted(() => vi.fn(() => vi.fn()));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast }));

import autoresolve from "@/services/autoresolve";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";
import SloAlertForm from "./SloAlertForm.vue";

const service = vi.mocked(autoresolve);
const zoConfig = store.state.zoConfig;

const slo = {
  id: "slo-123",
  name: "checkout-availability",
  target: 99.9,
  window_secs: 30 * 86400,
  slice_interval_secs: 300,
  group_by: [],
};
const SCALE = autoresolveSaved({ id: "s-scale", name: "Scale checkout workers" });

let wrapper: VueWrapper | undefined;

const mountForm = async (props: Record<string, unknown> = {}) => {
  wrapper = mount(SloAlertForm, {
    props: { slo, ...props },
    global: { plugins: [i18n, store], provide: { store } },
  });
  await flushPromises();
  await wrapper.find('[data-test="slos-sloalertcondition-preset-fast"]').trigger("click");
  return wrapper;
};
const field = () => wrapper!.findComponent(AlertDestinationsField);
const submit = async () => {
  await wrapper!.find('[data-test="slo-alert-form-submit"]').trigger("click");
  await flushPromises();
};

beforeEach(() => {
  store.state.zoConfig = { ...zoConfig, autoresolve_enabled: true };
  service.getSummary.mockResolvedValue(axiosReply(autoresolveSummary()));
  service.listSaved.mockResolvedValue(axiosReply({ autoresolve: [SCALE] }));
  service.addSavedTrigger.mockResolvedValue(axiosReply(SCALE));
  alerts.create_by_alert_id.mockResolvedValue({ data: { code: 200, id: "a-slo-new" } });
  alerts.update_by_alert_id.mockResolvedValue({ data: { code: 200 } });
});

afterEach(() => {
  wrapper?.unmount();
  queryClient.clear();
  vi.clearAllMocks();
  store.state.zoConfig = zoConfig;
});

describe("SloAlertForm AutoResolve group", () => {
  it("offers the org's AutoResolves in Destinations", async () => {
    await mountForm();
    expect(field().props("autoResolveOptions")).toEqual([
      { label: "Scale checkout workers", value: "s-scale", detail: SCALE.goal },
    ]);
  });

  it("offers none while AutoResolve is off", async () => {
    store.state.zoConfig = { ...zoConfig, autoresolve_enabled: false };
    await mountForm();
    expect(field().props("autoResolveOptions")).toBeUndefined();
  });

  it("saves a new alert whose only target is an AutoResolve, then links it under the new id", async () => {
    await mountForm();
    expect(field().props("notifiesNobody")).toBe(true);
    field().vm.$emit("update:autoResolves", ["s-scale"]);
    await flushPromises();
    expect(field().props("notifiesNobody")).toBe(false);

    await submit();

    expect(alerts.create_by_alert_id).toHaveBeenCalled();
    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-scale", { alert_id: "a-slo-new", kind: "alert" }],
    ]);
    expect(service.addSavedTrigger.mock.invocationCallOrder[0]).toBeGreaterThan(
      alerts.create_by_alert_id.mock.invocationCallOrder[0],
    );
    expect(wrapper!.emitted("saved")).toBeTruthy();
  });

  it("unlinks one dropped from an existing alert once the update is saved", async () => {
    const linked = {
      ...SCALE,
      triggers: [autoresolveSavedTrigger({ id: "t-slo", alert_id: "a-slo" })],
    };
    service.listSaved.mockResolvedValue(axiosReply({ autoresolve: [linked] }));
    service.removeSavedTrigger.mockResolvedValue(axiosReply(SCALE));
    alerts.get_by_alert_id.mockResolvedValue({
      data: { id: "a-slo", name: "slo-alert", destinations: ["dest1"], query_condition: {} },
    });
    await mountForm({ alertId: "a-slo" });
    expect(field().props("autoResolves")).toEqual(["s-scale"]);

    field().vm.$emit("update:autoResolves", []);
    await submit();

    expect(alerts.update_by_alert_id).toHaveBeenCalled();
    expect(service.removeSavedTrigger.mock.calls).toEqual([["default", "s-scale", "t-slo"]]);
    expect(service.removeSavedTrigger.mock.invocationCallOrder[0]).toBeGreaterThan(
      alerts.update_by_alert_id.mock.invocationCallOrder[0],
    );
  });

  it("drops the picks when the server copy is reloaded after an edit conflict", async () => {
    const linked = {
      ...SCALE,
      triggers: [autoresolveSavedTrigger({ id: "t-slo", alert_id: "a-slo" })],
    };
    service.listSaved.mockResolvedValue(axiosReply({ autoresolve: [linked] }));
    alerts.get_by_alert_id.mockResolvedValue({
      data: { id: "a-slo", name: "slo-alert", destinations: ["dest1"], query_condition: {} },
    });
    alerts.update_by_alert_id.mockRejectedValueOnce({
      response: { status: 409, data: { error_detail: "alert_edit_conflict" } },
    });
    await mountForm({ alertId: "a-slo" });
    field().vm.$emit("update:autoResolves", []);
    await submit();
    expect(field().props("autoResolves")).toEqual([]);

    const conflict = toast.mock.calls.find(([arg]: any[]) => arg?.action)![0] as any;
    conflict.action.handler();
    await flushPromises();

    expect(field().props("autoResolves")).toEqual(["s-scale"]);
    expect(service.removeSavedTrigger).not.toHaveBeenCalled();
  });

  it("counts the stored alert's on-call team as a target", async () => {
    store.state.zoConfig = { ...store.state.zoConfig, oncall_enabled: true };
    alerts.get_by_alert_id.mockResolvedValue({
      data: { id: "a-slo", name: "slo-alert", destinations: [], oncall_team: "payments" },
    });
    await mountForm({ alertId: "a-slo" });
    expect(field().props("notifiesNobody")).toBe(false);
  });

  it("disables the picker while the save is in flight", async () => {
    let finish: (value: unknown) => void = () => undefined;
    alerts.create_by_alert_id.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await mountForm();
    field().vm.$emit("update:autoResolves", ["s-scale"]);
    await submit();
    expect(field().props("disabled")).toBe(true);

    finish({ data: { code: 200, id: "a-slo-new" } });
    await flushPromises();
    expect(field().props("disabled")).toBe(false);
  });

  it("writes nothing when the org changes before the alert save is sent", async () => {
    const org = store.state.selectedOrganization;
    alerts.get_by_alert_id.mockResolvedValue({
      data: { id: "a-slo", name: "slo-alert", destinations: ["dest1"], query_condition: {} },
    });
    await mountForm({ alertId: "a-slo" });
    field().vm.$emit("update:autoResolves", ["s-scale"]);
    service.listSaved.mockImplementationOnce(async () => {
      store.state.selectedOrganization = { ...org, identifier: "other-org" };
      return axiosReply({ autoresolve: [SCALE] });
    });
    try {
      await submit();
      expect(alerts.update_by_alert_id).not.toHaveBeenCalled();
      expect(service.addSavedTrigger).not.toHaveBeenCalled();
      expect(wrapper!.emitted("saved")).toBeFalsy();
      expect(field().props("disabled")).toBe(false);
    } finally {
      store.state.selectedOrganization = org;
    }
  });

  it("keeps the alert saved and names a refused link", async () => {
    service.addSavedTrigger.mockRejectedValue(
      autoresolveRefusal(403, "You cannot update this alert."),
    );
    await mountForm();
    field().vm.$emit("update:autoResolves", ["s-scale"]);
    await submit();

    expect(wrapper!.emitted("saved")).toBeTruthy();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: "error",
        title: "Scale checkout workers was not attached to this alert",
        message: "You cannot update this alert.",
      }),
    );
  });
});
