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

import OnCallAddPhoneDialog from "@/components/oncall/OnCallAddPhoneDialog.vue";
import i18n from "@/locales";
import { queryClient } from "@/composables/query/queryClient";
import oncallService from "@/services/oncall";
import QRCode from "qrcode";
import { PAIRING_POLL_MS, pairingStatusQuery } from "@/services/oncall.queries";
import { oncallKeys } from "@/services/oncall.querykeys";
import store from "@/test/unit/helpers/store";
import { axiosReply } from "@/test/unit/helpers/mockService";
import type { PairingStatus } from "@/ts/interfaces/oncall";

vi.mock("@/services/oncall", () => ({
  default: { createPairing: vi.fn(), getPairing: vi.fn(), approvePairing: vi.fn() },
}));
vi.mock("qrcode", () => ({
  default: { toDataURL: vi.fn().mockResolvedValue("data:image/png;qr") },
}));

const service = vi.mocked(oncallService);
const t = i18n.global.t;
const ORG = store.state.selectedOrganization.identifier;
const CREATED = {
  code_id: "c_1",
  pairing_code: "code",
  qr_payload: "O2PAIR1 b2JzZXJ2ZS5hY21lLmlv code",
  expires_at: (Date.now() + 5 * 60_000) * 1000,
};
const PENDING: PairingStatus = {
  status: "pending_approval",
  device_name: "Pixel 8",
  os_version: "Android 15",
};

const stubs = {
  ODialog: {
    name: "ODialog",
    props: ["open", "title", "primaryButtonLabel", "secondaryButtonLabel", "primaryButtonDisabled"],
    emits: ["update:open", "click:primary", "click:secondary"],
    template: `<div v-if="open"><slot />
      <button v-if="primaryButtonLabel" data-test="primary" :disabled="primaryButtonDisabled" @click="$emit('click:primary')">{{ primaryButtonLabel }}</button>
      <button v-if="secondaryButtonLabel" data-test="secondary" @click="$emit('click:secondary')">{{ secondaryButtonLabel }}</button></div>`,
  },
  OText: { name: "OText", template: "<span><slot /></span>" },
  OSpinner: { name: "OSpinner", template: "<i data-test='spinner' />" },
  OInput: {
    name: "OInput",
    props: ["modelValue", "errorMessage"],
    emits: ["update:modelValue"],
    template: `<input :value="modelValue" @input="$emit('update:modelValue', $event.target.value)" />`,
  },
};

const render = () =>
  mount(OnCallAddPhoneDialog, {
    props: { open: true },
    global: { plugins: [i18n, store], stubs },
  });

const text = (wrapper: ReturnType<typeof render>) =>
  wrapper.find('[data-test="oncall-add-phone-body"]').text();

describe("OnCallAddPhoneDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
    service.createPairing.mockResolvedValue(axiosReply(CREATED));
    service.getPairing.mockResolvedValue(axiosReply({ status: "waiting" }));
  });

  it("opens on a fresh code's QR and its countdown", async () => {
    const wrapper = render();
    await flushPromises();

    expect(service.createPairing).toHaveBeenCalledWith({ org_identifier: ORG });
    // P1-R3: the server's payload is drawn as is; only the app's scanner reads it.
    expect(QRCode.toDataURL).toHaveBeenCalledWith(CREATED.qr_payload, expect.anything());
    expect(wrapper.find('[data-test="oncall-add-phone-qr"]').attributes("src")).toBe(
      "data:image/png;qr",
    );
    expect(wrapper.find('[data-test="oncall-add-phone-countdown"]').text()).toMatch(/4:5\d|5:00/);
    expect(service.getPairing).toHaveBeenCalledWith({ org_identifier: ORG, code_id: "c_1" });
  });

  /// A2a-R3: the web names the phone and asks for its number, never showing one.
  it("approves the claiming phone with the typed number", async () => {
    service.getPairing.mockResolvedValue(axiosReply(PENDING));
    service.approvePairing.mockResolvedValue(axiosReply(undefined));
    const wrapper = render();
    await flushPromises();

    expect(wrapper.find('[data-test="oncall-add-phone-device"]').text()).toBe(
      t("oncall.addPhoneApproveTitle", { device: "Pixel 8", os: "Android 15" }),
    );
    expect(wrapper.find('[data-test="primary"]').attributes("disabled")).toBeDefined();
    await wrapper.find("input").setValue("42");
    await wrapper.find('[data-test="primary"]').trigger("click");
    await flushPromises();

    expect(service.approvePairing).toHaveBeenCalledWith({
      org_identifier: ORG,
      code_id: "c_1",
      match_number: 42,
    });
  });

  /// A2a-R5: a wrong number burns the code, so the only way on is a new one.
  it("says a wrong number ended the code and starts again on a new one", async () => {
    service.getPairing.mockResolvedValue(axiosReply(PENDING));
    service.approvePairing.mockRejectedValue({
      response: { status: 409, data: { error: "wrong_number" } },
    });
    const wrapper = render();
    await flushPromises();
    await wrapper.find("input").setValue("24");
    await wrapper.find('[data-test="primary"]').trigger("click");
    await flushPromises();

    expect(text(wrapper)).toBe(t("oncall.addPhoneWrongNumber"));
    service.getPairing.mockResolvedValue(axiosReply({ status: "waiting" }));
    service.createPairing.mockResolvedValue(axiosReply({ ...CREATED, code_id: "c_2" }));
    await wrapper.find('[data-test="primary"]').trigger("click");
    await flushPromises();
    expect(service.createPairing).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-test="oncall-add-phone-qr"]').exists()).toBe(true);
  });

  it.each([
    [{ status: "approved", device_name: "Pixel 8" }, "oncall.addPhoneAdded"],
    [{ status: "burned", device_name: "Pixel 8" }, "oncall.addPhoneBurned"],
    [{ status: "expired" }, "oncall.addPhoneExpired"],
  ] as const)("shows the result of %j", async (status, key) => {
    service.getPairing.mockResolvedValue(axiosReply(status));
    const wrapper = render();
    await flushPromises();
    expect(text(wrapper)).toBe(t(key, { device: "Pixel 8" }));
  });

  it("says when three codes are already open", async () => {
    service.createPairing.mockRejectedValue({
      response: { status: 409, data: { error: "too_many_codes" } },
    });
    const wrapper = render();
    await flushPromises();
    expect(text(wrapper)).toBe(t("oncall.addPhoneTooMany"));
  });

  /// The device row exists only after the app's own save, so the lists refresh when the dialog closes.
  it("refreshes my phones and the teams' reach when closed after the phone was added", async () => {
    service.getPairing.mockResolvedValue(
      axiosReply({ status: "approved", device_name: "Pixel 8" }),
    );
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = render();
    await flushPromises();
    expect(invalidate).not.toHaveBeenCalled();

    await wrapper.find('[data-test="primary"]').trigger("click");
    await wrapper.setProps({ open: false });
    await flushPromises();

    expect(wrapper.emitted("update:open")?.at(-1)).toEqual([false]);
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
      oncallKeys.myDevices(ORG),
      oncallKeys.teamsAll(ORG),
    ]);
    invalidate.mockRestore();
  });

  it("refreshes nothing when closed before a phone was added", async () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = render();
    await flushPromises();
    await wrapper.find('[data-test="secondary"]').trigger("click");
    await wrapper.setProps({ open: false });
    await flushPromises();

    expect(invalidate).not.toHaveBeenCalled();
    invalidate.mockRestore();
  });

  it("polls every two seconds until the code has ended", () => {
    const interval = pairingStatusQuery(ORG, "c_1").refetchInterval as (q: unknown) => unknown;
    const at = (status?: string) => interval({ state: { data: status && { status } } });
    expect(PAIRING_POLL_MS).toBe(2000);
    expect([at(), at("waiting"), at("pending_approval")]).toEqual([2000, 2000, 2000]);
    expect([at("approved"), at("expired"), at("burned")]).toEqual([false, false, false]);
  });
});
