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

import OnCallMemberDevicesDrawer from "@/components/oncall/OnCallMemberDevicesDrawer.vue";
import { queryClient } from "@/composables/query/queryClient";
import i18n from "@/locales";
import oncallService from "@/services/oncall";
import { axiosReply } from "@/test/unit/helpers/mockService";
import store from "@/test/unit/helpers/store";
import type { DeviceView } from "@/ts/interfaces/oncall";
import { MICROS_PER_DAY } from "@/ts/interfaces/oncall";

vi.mock("@/services/oncall", () => ({
  default: { listMemberDevices: vi.fn(), deleteMemberDevice: vi.fn() },
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast }));

const service = vi.mocked(oncallService);
const ORG = store.state.selectedOrganization.identifier;

const stubs = {
  ODrawer: {
    name: "ODrawer",
    props: ["open", "title"],
    template: `<div v-if="open"><h2>{{ title }}</h2><slot /></div>`,
  },
  OButton: {
    name: "OButton",
    props: ["disabled", "loading"],
    template: `<button :disabled="disabled"><slot /></button>`,
  },
};

const DEVICE = {
  registration_id: "reg_1",
  install_id: "i_1",
  platform: 2,
  device_type: "phone",
  device_name: "Pixel 8",
  os_version: "Android 15",
  sound: "default",
  ring_through: 2,
  critical_alerts: true,
  enabled: true,
  verified_at: null,
  created_at: 1,
  stale: false,
  not_loud: false,
  signs_out_at: null,
} as DeviceView;

async function render(open = true) {
  const wrapper = mount(OnCallMemberDevicesDrawer, {
    props: { open, userEmail: "bob@o2.ai", name: "Bob" },
    global: { plugins: [i18n, store], stubs },
  });
  await flushPromises();
  return wrapper;
}

describe("OnCallMemberDevicesDrawer", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.clearAllMocks();
    service.listMemberDevices.mockResolvedValue(axiosReply({ devices: [DEVICE] }));
  });

  /// A6-R9: the member's phones with the same lines as My on-call, and no Send test.
  it("lists the member's phones without Send test", async () => {
    const wrapper = await render();

    expect(service.listMemberDevices).toHaveBeenCalledWith({
      org_identifier: ORG,
      user_email: "bob@o2.ai",
    });
    expect(wrapper.text()).toContain("Phones of Bob");
    const row = wrapper.find('[data-test="oncall-device"]').text();
    expect(row).toContain("Pixel 8");
    expect(row).toContain("Not verified: send a test and tap It rang");
    expect(row).toContain("Rings for every page");
    expect(row).toContain("Signed out of the app");
    expect(wrapper.find('[data-test="oncall-device-test-i_1"]').exists()).toBe(false);
  });

  /// A8-R1: a stale phone says how long since it was seen; its status chip is unchanged.
  it("says how long a stale phone has not been seen", async () => {
    const lastSeen = Date.now() * 1000 - 34 * MICROS_PER_DAY - 1_000_000;
    service.listMemberDevices.mockResolvedValue(
      axiosReply({ devices: [{ ...DEVICE, stale: true, last_seen_at: lastSeen }] }),
    );
    const wrapper = await render();
    const row = wrapper.find('[data-test="oncall-device"]').text();
    expect(row).toContain("Not seen for 34 days");
    expect(wrapper.find('[data-test="oncall-device-status-i_1"]').text()).toBe(
      "Not verified: send a test and tap It rang",
    );
  });

  it("reads nothing while closed", async () => {
    await render(false);
    expect(service.listMemberDevices).not.toHaveBeenCalled();
  });

  it("says when the member has no phone", async () => {
    service.listMemberDevices.mockResolvedValue(axiosReply({ devices: [] }));
    const wrapper = await render();
    expect(wrapper.text()).toContain("No phones get pages from the OpenObserve app yet");
  });

  /// A6-R9: Remove asks in the row, then calls the admin route and re-reads.
  it("removes a member's phone after an inline confirm", async () => {
    service.deleteMemberDevice.mockResolvedValue(axiosReply({ deleted: true }));
    const wrapper = await render();

    await wrapper.find('[data-test="oncall-device-remove-i_1"]').trigger("click");
    await wrapper.find('[data-test="oncall-device-remove-yes-i_1"]').trigger("click");
    await flushPromises();

    expect(service.deleteMemberDevice).toHaveBeenCalledWith({
      org_identifier: ORG,
      user_email: "bob@o2.ai",
      install_id: "i_1",
    });
    expect(service.listMemberDevices).toHaveBeenCalledTimes(2);
    expect(toast).toHaveBeenCalledWith({ variant: "success", message: "Pixel 8 removed" });
  });
});
