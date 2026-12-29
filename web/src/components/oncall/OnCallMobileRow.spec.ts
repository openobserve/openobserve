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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import OnCallMobileRow from "@/components/oncall/OnCallMobileRow.vue";
import { queryClient } from "@/composables/query/queryClient";
import i18n from "@/locales";
import oncallService from "@/services/oncall";
import { axiosReply } from "@/test/unit/helpers/mockService";
import store from "@/test/unit/helpers/store";
import type { DeviceView } from "@/ts/interfaces/oncall";
import { MICROS_PER_DAY } from "@/ts/interfaces/oncall";

vi.mock("@/services/oncall", () => ({
  default: { listMyDevices: vi.fn(), testMyDevice: vi.fn(), deleteMyDevice: vi.fn() },
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast }));

const service = vi.mocked(oncallService);
const ORG = store.state.selectedOrganization.identifier;

const stubs = {
  OnCallAddPhoneDialog: { name: "OnCallAddPhoneDialog", template: "<i />" },
  OButton: {
    name: "OButton",
    props: ["disabled", "loading"],
    template: `<button :disabled="disabled"><slot /></button>`,
  },
};

function device(over: Partial<DeviceView> = {}): DeviceView {
  return {
    registration_id: "reg_1",
    install_id: "i_1",
    platform: 2,
    device_type: "phone",
    device_name: "Pixel 8",
    os_version: "Android 15",
    app_version: "1.0.0",
    sound: "default",
    ring_through: 1,
    critical_alerts: true,
    enabled: true,
    verified_at: 5,
    disabled_reason: null,
    last_seen_at: null,
    created_at: 1,
    stale: false,
    not_loud: false,
    signs_out_at: Date.now() * 1000 + 60 * MICROS_PER_DAY,
    ...over,
  };
}

async function render(devices: DeviceView[]) {
  service.listMyDevices.mockResolvedValue(axiosReply({ devices }));
  const wrapper = mount(OnCallMobileRow, { global: { plugins: [i18n, store], stubs } });
  await flushPromises();
  return wrapper;
}

const refusal = (status: number, error: string) => ({ response: { status, data: { error } } });

describe("OnCallMobileRow", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.clearAllMocks();
  });

  /// A6-R8: each phone with its kind, OS, status, ring-through and sign-out lines.
  it("lists each phone with its lines", async () => {
    const wrapper = await render([
      device(),
      device({
        install_id: "i_2",
        device_name: "iPad",
        device_type: "tablet",
        platform: 1,
        os_version: "iPadOS 18",
        ring_through: 3,
        not_loud: true,
        signs_out_at: null,
      }),
    ]);

    const rows = wrapper.findAll('[data-test="oncall-device"]');
    expect(rows).toHaveLength(2);
    const pixel = rows[0].text();
    expect(pixel).toContain("Pixel 8");
    expect(pixel).toContain("Phone");
    expect(pixel).toContain("Android 15");
    expect(pixel).toContain("Verified");
    expect(pixel).toContain("Rings for P1, P2");
    expect(pixel).not.toContain("Signs out");
    const ipad = rows[1].text();
    expect(ipad).toContain("Tablet");
    expect(ipad).toContain("Never rings out loud");
    expect(ipad).toContain("Signed out of the app");
    expect(ipad).not.toContain("still rings");
    expect(rows[1].find('[data-test="oncall-device-status-i_2"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="oncall-mobile-add"]').exists()).toBe(true);
  });

  /// W3: a phone that is off offers no test, and says the way back.
  it("offers a phone that is off no test and says how to bring it back", async () => {
    const wrapper = await render([device({ disabled_reason: "app_removed" })]);
    const row = wrapper.find('[data-test="oncall-device"]');
    expect(row.text()).toContain("Not reachable: the app was removed");
    expect(row.text()).toContain("Remove this phone and add it again.");
    expect(row.find('[data-test="oncall-device-test-i_1"]').exists()).toBe(false);
    expect(row.find('[data-test="oncall-device-remove-i_1"]').exists()).toBe(true);
  });

  it("keeps the hint and Add a phone when there is no phone", async () => {
    const wrapper = await render([]);
    expect(wrapper.text()).toContain("Get pages on your phone with the OpenObserve app");
    expect(wrapper.find('[data-test="oncall-device"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="oncall-mobile-add"]').exists()).toBe(true);
  });

  /// A6-R8: Send test answers success, a disabled phone and push off each in its own words.
  it.each([
    [null, "Test sent to Pixel 8", "success"],
    [
      refusal(409, "device_disabled"),
      "Pixel 8 cannot get pages right now, so no test was sent",
      "error",
    ],
    [
      refusal(403, "push_off"),
      "Mobile app paging is turned off for this deployment, so no test was sent",
      "error",
    ],
  ])("sends a test (%o)", async (failure, message, variant) => {
    if (failure) service.testMyDevice.mockRejectedValueOnce(failure);
    else
      service.testMyDevice.mockResolvedValueOnce(
        axiosReply({ test_id: "t", relay_status: "accepted" }),
      );
    const wrapper = await render([device()]);

    await wrapper.find('[data-test="oncall-device-test-i_1"]').trigger("click");
    await flushPromises();

    expect(service.testMyDevice).toHaveBeenCalledWith({ org_identifier: ORG, install_id: "i_1" });
    expect(toast).toHaveBeenCalledWith({ variant, message });
  });

  it.each([
    [
      "unavailable",
      "Test not sent to Pixel 8: could not reach the push service. Try again in a few minutes. If it keeps failing, ask your OpenObserve admin.",
    ],
    [
      "a_newer_status",
      "Test not sent to Pixel 8: this server can't send pushes yet. Ask your OpenObserve admin.",
    ],
  ])("shows an error when a 200 answer says %s", async (relay_status, message) => {
    service.testMyDevice.mockResolvedValueOnce(axiosReply({ test_id: "t", relay_status }));
    const wrapper = await render([device()]);

    await wrapper.find('[data-test="oncall-device-test-i_1"]').trigger("click");
    await flushPromises();

    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith({ variant: "error", message });
  });

  /// W4: the page's refresh button reaches the phone list through this.
  it("reads the phones again on refresh", async () => {
    const wrapper = await render([device()]);
    await (wrapper.vm as unknown as { refresh: () => Promise<void> }).refresh();
    expect(service.listMyDevices).toHaveBeenCalledTimes(2);
  });

  describe("after Send test (W4)", () => {
    const SECOND = 1000;
    let wrapper: Awaited<ReturnType<typeof render>>;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      service.testMyDevice.mockResolvedValue(
        axiosReply({ test_id: "t", relay_status: "accepted" }),
      );
    });
    afterEach(() => {
      wrapper.unmount();
      vi.useRealTimers();
    });

    async function send(installId = "i_1") {
      await wrapper.find(`[data-test="oncall-device-test-${installId}"]`).trigger("click");
      await flushPromises();
      service.listMyDevices.mockClear();
    }
    async function pass(seconds: number) {
      for (let s = 0; s < seconds; s += 5) {
        await vi.advanceTimersByTimeAsync(5 * SECOND);
        await flushPromises();
      }
    }

    it("reads the phones every 5 s until that phone is verified", async () => {
      wrapper = await render([device({ verified_at: null })]);
      await send();
      await pass(10);
      expect(service.listMyDevices).toHaveBeenCalledTimes(2);

      service.listMyDevices.mockResolvedValue(axiosReply({ devices: [device()] }));
      await pass(5);
      expect(wrapper.text()).toContain("Verified");
      await pass(60);
      expect(service.listMyDevices).toHaveBeenCalledTimes(3);
    });

    it("stops after 2 minutes", async () => {
      wrapper = await render([device({ verified_at: null })]);
      await send();
      await pass(300);
      expect(service.listMyDevices).toHaveBeenCalledTimes(24);
    });

    it("stops when the page is left", async () => {
      wrapper = await render([device({ verified_at: null })]);
      await send();
      wrapper.unmount();
      await pass(30);
      expect(service.listMyDevices).not.toHaveBeenCalled();
    });

    it("keeps waiting for the first phone when a verified one is tested", async () => {
      wrapper = await render([device({ verified_at: null }), device({ install_id: "i_2" })]);
      await send();
      await send("i_2");
      await pass(10);
      expect(service.listMyDevices).toHaveBeenCalledTimes(2);
    });

    it("keeps one timer when a second phone is tested", async () => {
      wrapper = await render([
        device({ verified_at: null }),
        device({ verified_at: null, install_id: "i_2" }),
      ]);
      await send();
      await send("i_2");
      await pass(10);
      expect(service.listMyDevices).toHaveBeenCalledTimes(2);
    });

    it("waits for nothing when the test was not sent", async () => {
      service.testMyDevice.mockResolvedValue(
        axiosReply({ test_id: "t", relay_status: "unavailable" }),
      );
      wrapper = await render([device({ verified_at: null })]);
      await send();
      await pass(30);
      expect(service.listMyDevices).not.toHaveBeenCalled();
    });
  });

  /// A6-R8: Remove asks in the row first, then removes and re-reads the list.
  it("removes a phone after an inline confirm", async () => {
    service.deleteMyDevice.mockResolvedValue(axiosReply({ deleted: true }));
    const wrapper = await render([device()]);

    await wrapper.find('[data-test="oncall-device-remove-i_1"]').trigger("click");
    expect(service.deleteMyDevice).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="oncall-device-remove-ask-i_1"]').text()).toContain(
      "Remove Pixel 8? It is signed out and stops getting pages from all your organisations.",
    );
    service.listMyDevices.mockResolvedValue(axiosReply({ devices: [] }));
    await wrapper.find('[data-test="oncall-device-remove-yes-i_1"]').trigger("click");
    await flushPromises();

    expect(service.deleteMyDevice).toHaveBeenCalledWith({ org_identifier: ORG, install_id: "i_1" });
    expect(service.listMyDevices).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-test="oncall-device"]').exists()).toBe(false);
  });

  it("keeps the phone when the confirm is cancelled", async () => {
    const wrapper = await render([device()]);

    await wrapper.find('[data-test="oncall-device-remove-i_1"]').trigger("click");
    await wrapper.find('[data-test="oncall-device-remove-no-i_1"]').trigger("click");

    expect(wrapper.find('[data-test="oncall-device-remove-ask-i_1"]').exists()).toBe(false);
    expect(service.deleteMyDevice).not.toHaveBeenCalled();
  });
});
