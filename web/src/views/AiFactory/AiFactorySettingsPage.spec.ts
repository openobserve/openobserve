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
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { createStore } from "vuex";
import { beforeEach, describe, expect, it, vi } from "vitest";

import i18n from "@/locales";
import aiFactoryService from "@/services/ai_factory";
import SettingsPage from "./SettingsPage.vue";

vi.mock("@/services/ai_factory", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/services/ai_factory")>();
  return {
    ...original,
    default: { getSettings: vi.fn(), putSettings: vi.fn() },
  };
});

vi.mock("vue-router", () => ({
  useRoute: () => ({ query: {}, name: "aiFactorySettings" }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));

const document = () => ({
  site: {
    name: "Site 1",
    site_meter_id: "TAP-01",
    cooling_meter_ids: ["TAP-C1"],
    energy_price_per_kwh: null,
    currency: "USD",
  },
  tenants: [
    {
      id: "acme",
      display_name: "Acme",
      reservation: "spot",
      rules: [{ kind: "slurm_account", values: ["acme"] }],
    },
  ],
  thresholds: { tensor_floor: 0.05, sm_low: 0.3 },
  rate_cards: [],
  slas: [],
  threshold_help: { tensor_floor: "Tensor activity below this counts a GPU as idle." },
});

const mountPage = () =>
  mount(SettingsPage, {
    global: {
      plugins: [
        i18n,
        createStore({ state: { selectedOrganization: { identifier: "default" } } }),
        [
          VueQueryPlugin,
          { queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        ],
      ],
      stubs: { AiFactoryPageChrome: { template: "<div><slot /></div>" } },
    },
  });

describe("Settings page", () => {
  const service = aiFactoryService as unknown as {
    getSettings: ReturnType<typeof vi.fn>;
    putSettings: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    service.getSettings.mockResolvedValue({ data: document() });
  });

  it("renders every threshold generically with its help text from the server", async () => {
    const wrapper = mountPage();
    await flushPromises();
    const thresholds = wrapper.find("[data-test='ai-factory-thresholds']");
    expect(thresholds.text()).toContain("tensor_floor");
    expect(thresholds.text()).toContain("sm_low");
    expect(thresholds.text()).toContain("Tensor activity below this counts a GPU as idle.");
  });

  it("PUTs the whole document without the read-only help map", async () => {
    service.putSettings.mockResolvedValue({ data: {} });
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.find("[data-test='ai-factory-settings-save']").trigger("click");
    await flushPromises();
    expect(service.putSettings).toHaveBeenCalledTimes(1);
    const [org, sent] = service.putSettings.mock.calls[0];
    expect(org).toBe("default");
    expect("threshold_help" in sent).toBe(false);
    expect(sent.thresholds).toEqual({ tensor_floor: 0.05, sm_low: 0.3 });
    expect(sent.tenants[0].rules[0]).toEqual({ kind: "slurm_account", values: ["acme"] });
    expect(sent.tenants[0].reservation).toBe("spot");
  });

  it("shows the server's 400 message naming the field", async () => {
    service.putSettings.mockRejectedValue({
      response: { status: 400, data: { code: 400, message: "unknown field `bogus`" } },
    });
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.find("[data-test='ai-factory-settings-save']").trigger("click");
    await flushPromises();
    expect(wrapper.find("[data-test='ai-factory-settings-error']").text()).toContain(
      "unknown field `bogus`",
    );
  });

  it("adds a tenant row to the draft", async () => {
    service.putSettings.mockResolvedValue({ data: {} });
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.find("[data-test='ai-factory-add-tenant']").trigger("click");
    await wrapper.find("[data-test='ai-factory-settings-save']").trigger("click");
    await flushPromises();
    expect(service.putSettings.mock.calls[0][1].tenants).toHaveLength(2);
  });

  it("adds a rate card without a price, so it cannot be saved until one is typed", async () => {
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.find("[data-test='ai-factory-add-rate-card']").trigger("click");
    await wrapper.find("[data-test='ai-factory-settings-save']").trigger("click");
    await flushPromises();
    expect(service.putSettings).not.toHaveBeenCalled();
  });

  it("does not save while a rate card price is empty", async () => {
    service.getSettings.mockResolvedValue({
      data: {
        ...document(),
        rate_cards: [{ gpu_model: "GB200", reservation: "reserved", price_per_gpu_hour: null }],
      },
    });
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.find("[data-test='ai-factory-settings-save']").trigger("click");
    await flushPromises();
    expect(service.putSettings).not.toHaveBeenCalled();
  });
});
