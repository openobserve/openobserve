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

import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import OnCallRelayBanner from "@/components/oncall/OnCallRelayBanner.vue";
import i18n from "@/locales";
import oncallService from "@/services/oncall";
import { axiosReply } from "@/test/unit/helpers/mockService";
import store from "@/test/unit/helpers/store";

vi.mock("@/services/oncall", () => ({ default: { getRelayStatus: vi.fn() } }));

const service = vi.mocked(oncallService);
const ORIGINAL_ORG = store.state.selectedOrganization;
const ORG = ORIGINAL_ORG.identifier;
const STOPS_AT = Date.UTC(2027, 0, 15, 12) * 1000;

const setAdmin = (admin: boolean | undefined) => {
  (store.state.selectedOrganization as Record<string, unknown>).is_org_admin = admin;
};

async function render() {
  const wrapper = mount(OnCallRelayBanner, {
    global: {
      plugins: [i18n, store],
      stubs: { OBanner: { name: "OBanner", template: "<div><slot /></div>" } },
    },
  });
  await flushPromises();
  return wrapper;
}

describe("OnCallRelayBanner", () => {
  // A banner left mounted would refetch when the next test flips the shared store's admin flag.
  enableAutoUnmount(afterEach);
  beforeEach(() => {
    vi.clearAllMocks();
    setAdmin(true);
    store.state.zoConfig.oncall_push_on = true;
  });
  afterEach(() => {
    store.state.selectedOrganization = ORIGINAL_ORG;
    setAdmin(undefined);
    delete store.state.zoConfig.oncall_push_on;
  });

  /// While this deployment sends no push, no relay notice is asked for or shown.
  it.each([false, undefined])(
    "asks nothing and shows nothing while oncall_push_on is %s",
    async (pushOn) => {
      store.state.zoConfig.oncall_push_on = pushOn;
      service.getRelayStatus.mockResolvedValue(
        axiosReply({ push_stops_at: STOPS_AT, clock_skew: null }),
      );
      const wrapper = await render();
      expect(service.getRelayStatus).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="oncall-relay-banner"]').exists()).toBe(false);
    },
  );

  /// A8-R11: an admin is told the date push stops while the licence is in grace.
  it("tells an admin when push stops", async () => {
    service.getRelayStatus.mockResolvedValue(
      axiosReply({ push_stops_at: STOPS_AT, clock_skew: null, update_needed: false }),
    );
    const wrapper = await render();
    expect(service.getRelayStatus).toHaveBeenCalledWith({ org_identifier: ORG });
    expect(wrapper.find('[data-test="oncall-relay-push-stops"]').text()).toBe(
      "Mobile app push stops on Jan 15, 2027: renew the licence.",
    );
    expect(wrapper.find('[data-test="oncall-relay-clock-skew"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="oncall-relay-update-needed"]').exists()).toBe(false);
  });

  /// A8-R11: an admin is told the clock is off, by the size of the skew either way.
  it("tells an admin the server clock is off", async () => {
    service.getRelayStatus.mockResolvedValue(
      axiosReply({
        push_stops_at: null,
        clock_skew: { at: STOPS_AT, secs: -42 },
        update_needed: false,
      }),
    );
    const wrapper = await render();
    expect(wrapper.find('[data-test="oncall-relay-clock-skew"]').text()).toBe(
      "This server's clock is off by 42 seconds, so the push relay refuses it. Check NTP.",
    );
    expect(wrapper.find('[data-test="oncall-relay-push-stops"]').exists()).toBe(false);
  });

  /// A11-R5: an admin is told to update while the relay refuses this server's protocol revision.
  it("tells an admin to update OpenObserve", async () => {
    service.getRelayStatus.mockResolvedValue(
      axiosReply({ push_stops_at: null, clock_skew: null, update_needed: true }),
    );
    const wrapper = await render();
    expect(wrapper.find('[data-test="oncall-relay-update-needed"]').text()).toBe(
      "Update OpenObserve to keep mobile push.",
    );
    expect(wrapper.find('[data-test="oncall-relay-push-stops"]').exists()).toBe(false);
  });

  it("asks nothing and shows nothing to a non-admin", async () => {
    setAdmin(false);
    const wrapper = await render();
    expect(service.getRelayStatus).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="oncall-relay-banner"]').exists()).toBe(false);
  });

  it("shows nothing when the relay has nothing to say", async () => {
    service.getRelayStatus.mockResolvedValue(
      axiosReply({ push_stops_at: null, clock_skew: null, update_needed: false }),
    );
    const wrapper = await render();
    expect(service.getRelayStatus).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-test="oncall-relay-banner"]').exists()).toBe(false);
  });

  it("logs a failed read and shows nothing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = new Error("boom");
    service.getRelayStatus.mockRejectedValue(boom);
    const wrapper = await render();
    expect(wrapper.find('[data-test="oncall-relay-banner"]').exists()).toBe(false);
    expect(error).toHaveBeenCalledWith("Failed to read the push relay status:", boom);
    error.mockRestore();
  });

  /// The pages stay mounted across an org switch, so the banner follows the selected org.
  it("drops the notice when the admin switches to an org they only belong to", async () => {
    service.getRelayStatus.mockResolvedValue(
      axiosReply({ push_stops_at: STOPS_AT, clock_skew: null, update_needed: false }),
    );
    const wrapper = await render();
    expect(wrapper.find('[data-test="oncall-relay-banner"]').exists()).toBe(true);

    store.state.selectedOrganization = { identifier: "org_b", is_org_admin: false } as never;
    await flushPromises();

    expect(wrapper.find('[data-test="oncall-relay-banner"]').exists()).toBe(false);
    expect(service.getRelayStatus).toHaveBeenCalledTimes(1);
  });

  /// The admin flag can land after the page opens, once the org's config loads.
  it("reads the notice once the admin flag arrives on the same org", async () => {
    setAdmin(undefined);
    service.getRelayStatus.mockResolvedValue(
      axiosReply({ push_stops_at: STOPS_AT, clock_skew: null, update_needed: false }),
    );
    const wrapper = await render();
    expect(service.getRelayStatus).not.toHaveBeenCalled();

    setAdmin(true);
    await flushPromises();

    expect(service.getRelayStatus).toHaveBeenCalledWith({ org_identifier: ORG });
    expect(wrapper.find('[data-test="oncall-relay-banner"]').exists()).toBe(true);
  });

  it("ignores a reply that lands after the org changed", async () => {
    let answer: (value: unknown) => void = () => {};
    service.getRelayStatus.mockReturnValueOnce(
      new Promise((resolve) => (answer = resolve)) as never,
    );
    const wrapper = await render();

    store.state.selectedOrganization = { identifier: "org_b", is_org_admin: false } as never;
    await flushPromises();
    answer(axiosReply({ push_stops_at: STOPS_AT, clock_skew: null, update_needed: false }));
    await flushPromises();

    expect(wrapper.find('[data-test="oncall-relay-banner"]').exists()).toBe(false);
  });
});
