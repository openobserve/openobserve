// Copyright 2026 OpenObserve Inc.

import { expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createStore } from "vuex";
import { createMemoryHistory, createRouter } from "vue-router";
import dashboardsService from "@/services/dashboards";
import i18n from "@/locales";
import TemplateSuggestionCards from "./TemplateSuggestionCards.vue";

const json = vi.hoisted(() => ({ fail: true }));
const toast = vi.hoisted(() => vi.fn());

vi.mock("@/assets/dashboards/host_metrics.dashboard.json", () => {
  if (json.fail) throw new Error("chunk failed");
  return { default: { title: "Host Metrics" } };
});
vi.mock("@/services/dashboards", () => ({
  default: { list: vi.fn(), create: vi.fn(), delete: vi.fn() },
}));
vi.mock("@/composables/useHostMetricsDashboard", () => ({
  HOST_METRICS_DASHBOARD_TITLE: "Host Metrics",
  importHostMetricsDashboard: vi.fn().mockResolvedValue({
    status: "exists",
    dashboardId: "dash-old",
    folderId: "default",
  }),
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast }));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

it("keeps the old dashboard when the bundled one cannot load, and a second try replaces it", async () => {
  vi.mocked(dashboardsService.delete).mockResolvedValue({} as any);
  vi.mocked(dashboardsService.create).mockResolvedValue({
    data: { version: 8, v8: { dashboardId: "dash-new" } },
  } as any);
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/:all(.*)*", component: { template: "<div />" } }],
  });
  const wrapper = mount(TemplateSuggestionCards, {
    props: { activeFolderId: "default", filterQuery: "" },
    global: {
      plugins: [
        createStore({
          state: { selectedOrganization: { identifier: "test-org" }, theme: "light" },
        }),
        router,
        i18n,
      ],
      stubs: { ODialog: { template: "<div><slot /><slot name='footer' /></div>" } },
    },
  });
  const replace = async () => {
    await wrapper.find('[data-test="template-card-hostmetrics"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-test="template-replace-confirm-ok"]').trigger("click");
    await flushPromises();
  };

  await replace();
  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" })),
  );
  expect(dashboardsService.delete).not.toHaveBeenCalled();

  json.fail = false;
  await replace();
  await vi.waitFor(() => expect(dashboardsService.create).toHaveBeenCalledTimes(1), 2000);
  expect(dashboardsService.delete).toHaveBeenCalledTimes(1);
  wrapper.unmount();
});
