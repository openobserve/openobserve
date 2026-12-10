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

// T1.2 wiring (design 4.2/§6): auto-import on `detected` + the view-host-dashboard action.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import { createStore } from "vuex";
import { createRouter, createMemoryHistory } from "vue-router";
import { ref } from "vue";
import { SETUP_CARD_ONBOARDING, type SetupCardPresets } from "./types";
import i18n from "@/locales";
import { b64EncodeStandard } from "@/utils/formatters";
import DataSourceSetupCard from "./DataSourceSetupCard.vue";

const credentialMock = vi.hoisted(() => ({ ready: true }));

vi.mock("@/composables/useOrgCredential", async () => {
  const { computed } = await import("vue");
  return {
    useOrgCredential: () => ({ ready: computed(() => credentialMock.ready) }),
  };
});

const { importHostMetricsDashboard, importSetupDashboard, toastMock } = vi.hoisted(() => ({
  importHostMetricsDashboard: vi.fn(),
  importSetupDashboard: vi.fn(),
  toastMock: vi.fn(),
}));

vi.mock("@/composables/useSetupDashboardImport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/useSetupDashboardImport")>()),
  importSetupDashboard,
}));

vi.mock("@/composables/useHostMetricsDashboard", () => ({
  importHostMetricsDashboard,
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: toastMock }));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
import analytics from "@/services/product_analytics";

vi.mock("@/composables/useIngestion", () => ({
  default: () => ({
    endpoint: ref({
      url: "https://test.openobserve.ai",
      host: "test.openobserve.ai",
      port: 443,
      protocol: "https",
      tls: true,
    }),
  }),
}));

// The renderer is presentational — stub it and drive its emits directly.
const rendererStub = {
  name: "SetupCardRenderer",
  props: ["content", "subs", "tokenState"],
  emits: ["detected", "step-action", "state", "received", "hosting-change"],
  template: '<div data-test="renderer-stub" />',
};

// Comparing against the same translation the component uses catches a wrong key either side of the locale landing.
const t = (key: string) => i18n.global.t(key);

describe("DataSourceSetupCard — host metrics auto-import wiring", () => {
  let wrapper: VueWrapper<any>;
  let store: any;
  let router: any;

  const mountCard = (slug: string, passcode = "pc", features: Record<string, string> = {}) => {
    store = createStore({
      state: {
        zoConfig: { features },
        selectedOrganization: { identifier: "test-org" },
        userInfo: { email: "t@e.com" },
        organizationData: { organizationPasscode: passcode },
        theme: "light",
      },
    });
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/", component: { template: "<div />" } },
        { path: "/infra/hosts", name: "infraHosts", component: { template: "<div />" } },
        { path: "/dashboards/view", name: "viewDashboard", component: { template: "<div />" } },
      ],
    });
    vi.spyOn(router, "push");
    vi.spyOn(router, "replace");
    return mount(DataSourceSetupCard, {
      props: { slug },
      global: {
        plugins: [store, router, i18n],
        stubs: { SetupCardRenderer: rendererStub },
      },
    });
  };

  const renderer = () => wrapper.findComponent({ name: "SetupCardRenderer" });

  beforeEach(() => {
    vi.clearAllMocks();
    credentialMock.ready = true;
    importHostMetricsDashboard.mockResolvedValue({
      status: "created",
      dashboardId: "dash-1",
      folderId: "default",
    });
  });

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  const unavailableBanner = () =>
    wrapper.find('[data-test="data-source-setup-card-passcode-unavailable"]');

  it("holds token blocks while the credential loads, with no blank token", () => {
    credentialMock.ready = false;
    wrapper = mountCard("macos", "");
    expect(renderer().props("subs").token).toBe("");
    expect(renderer().props("tokenState")).toBe("loading");
    expect(unavailableBanner().exists()).toBe(false);
  });

  it("encodes the org passcode once the credential has loaded", () => {
    wrapper = mountCard("macos");
    expect(renderer().props("subs").token).toBe(b64EncodeStandard("t@e.com:pc"));
    expect(renderer().props("tokenState")).toBe("ready");
    expect(unavailableBanner().exists()).toBe(false);
  });

  it("says so in the card when the settled read carries no passcode", () => {
    wrapper = mountCard("kubernetes", "");
    expect(renderer().props("tokenState")).toBe("unavailable");
    expect(unavailableBanner().exists()).toBe(true);
  });

  describe("license locks", () => {
    const stepAction = (id: string) =>
      renderer()
        .props("content")
        .steps.find((s: any) => s.action?.id === id)?.action;

    it("skips the auto-import and locks the dashboard action when dashboards are locked", async () => {
      wrapper = mountCard("linux", "pc", { dashboards: "locked" });
      renderer().vm.$emit("detected", 4);
      renderer().vm.$emit("step-action", "view-host-dashboard");
      await flushPromises();

      expect(importHostMetricsDashboard).not.toHaveBeenCalled();
      expect(toastMock).not.toHaveBeenCalled();
      expect(stepAction("view-host-dashboard")).toMatchObject({ disabled: true, icon: "lock" });
      expect(stepAction("view-host-dashboard").disabledReason).toBeTruthy();
    });

    it("skips the companion dashboard import when dashboards are locked", async () => {
      wrapper = mountCard("nvidiaDcgm", "pc", { dashboards: "locked" });
      renderer().vm.$emit("detected", 1);
      renderer().vm.$emit("step-action", "open-setup-dashboard");
      await flushPromises();

      expect(importSetupDashboard).not.toHaveBeenCalled();
      expect(stepAction("open-setup-dashboard")).toMatchObject({ disabled: true, icon: "lock" });
    });

    it("drops the View hosts toast action when host monitoring is locked", async () => {
      wrapper = mountCard("linux", "pc", { host_monitoring: "locked" });
      renderer().vm.$emit("detected", 4);
      await flushPromises();

      expect(importHostMetricsDashboard).toHaveBeenCalledTimes(1);
      expect(toastMock.mock.calls[0][0].action).toBeUndefined();
    });

    it("leaves the dashboard action untouched when dashboards are enabled", () => {
      wrapper = mountCard("linux", "pc", { dashboards: "enabled" });

      expect(stepAction("view-host-dashboard").disabled).toBeFalsy();
      expect(stepAction("view-host-dashboard").disabledReason).toBeUndefined();
    });
  });

  it.each(["linux", "windows", "macos"])(
    "imports the host dashboard when detection connects on the %s card",
    async (slug) => {
      wrapper = mountCard(slug);
      renderer().vm.$emit("detected", 4);
      await flushPromises();
      expect(importHostMetricsDashboard).toHaveBeenCalledWith("test-org");
    },
  );

  it("is a no-op for every non-host slug (the AWS EC2 embed guarantee)", async () => {
    wrapper = mountCard("sqlServer");
    renderer().vm.$emit("detected", 4);
    renderer().vm.$emit("step-action", "view-host-dashboard");
    await flushPromises();
    expect(importHostMetricsDashboard).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
  });

  it.each(["linux", "sqlServer"])(
    "forwards the renderer's detected emit for the %s slug (embedding pages react to it)",
    async (slug) => {
      wrapper = mountCard(slug);
      renderer().vm.$emit("detected", 4);
      await flushPromises();
      // The Hosts empty state flips live off this emit — the card's state never reaches it otherwise.
      expect(wrapper.emitted("detected")).toEqual([[4]]);
    },
  );

  it("forwards the renderer's state and received emits (onboarding pins them in a bar)", async () => {
    wrapper = mountCard("linux");
    const result = { streamName: "system_cpu_time", streamType: "metrics", count: 4 };
    renderer().vm.$emit("state", "no-requests");
    renderer().vm.$emit("received", result);
    await flushPromises();
    expect(wrapper.emitted("state")).toEqual([["no-requests"]]);
    expect(wrapper.emitted("received")).toEqual([[result]]);
    // `detected` stays count-only for the pages that bind it.
    expect(wrapper.emitted("detected")).toBeUndefined();
  });

  it("writes the picked hosting tab into ?hosting= with replace, keeping the other params", async () => {
    wrapper = mountCard("postgres");
    await router.push({ path: "/", query: { org_identifier: "test-org", hosting: "self-hosted" } });
    router.replace.mockClear();
    router.push.mockClear();
    renderer().vm.$emit("hosting-change", "rds");
    await flushPromises();
    expect(router.replace).toHaveBeenCalledWith({
      query: { org_identifier: "test-org", hosting: "rds" },
    });
    expect(router.push).not.toHaveBeenCalled();
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "test-org", hosting: "rds" });
  });

  it("toasts hostDashboardImported with the View Hosts action on created", async () => {
    wrapper = mountCard("linux");
    renderer().vm.$emit("detected", 4);
    await flushPromises();
    expect(toastMock).toHaveBeenCalledTimes(1);
    const opts = toastMock.mock.calls[0][0];
    expect(opts.variant).toBe("success");
    // Copy leads with the destination the button opens (pass-4 finding 1).
    expect(opts.message).toBe(t("ingestion.setupCard.hostDashboardImported"));
    expect(opts.action.label).toBe(t("ingestion.setupCard.viewHosts"));
  });

  it("the toast action opens Infra → Hosts with the captured org", async () => {
    wrapper = mountCard("linux");
    renderer().vm.$emit("detected", 4);
    await flushPromises();
    // Org switches between detect and toast click — the captured org must win.
    store.state.selectedOrganization.identifier = "other-org";
    toastMock.mock.calls[0][0].action.handler();
    await flushPromises();
    expect(router.push).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/infra/hosts",
        query: expect.objectContaining({ org_identifier: "test-org" }),
      }),
    );
  });

  it("toasts the hostDashboardExists variant, still carrying View Hosts, on exists", async () => {
    importHostMetricsDashboard.mockResolvedValue({
      status: "exists",
      dashboardId: "dash-old",
      folderId: "default",
    });
    wrapper = mountCard("linux");
    renderer().vm.$emit("detected", 4);
    await flushPromises();
    const opts = toastMock.mock.calls[0][0];
    expect(opts.message).toBe(t("ingestion.setupCard.hostDashboardExists"));
    expect(opts.action.label).toBe(t("ingestion.setupCard.viewHosts"));
  });

  it("stays silent when the auto-path import errors (user didn't invoke it)", async () => {
    importHostMetricsDashboard.mockResolvedValue({
      status: "error",
      kind: "forbidden",
      message: "403",
    });
    wrapper = mountCard("linux");
    renderer().vm.$emit("detected", 4);
    await flushPromises();
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("navigates the view-host-dashboard step button to the known dashboard id", async () => {
    wrapper = mountCard("linux");
    renderer().vm.$emit("detected", 4);
    await flushPromises();
    renderer().vm.$emit("step-action", "view-host-dashboard");
    await flushPromises();
    // The detect-time import already yielded the id — no second import.
    expect(importHostMetricsDashboard).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/dashboards/view",
        query: expect.objectContaining({
          org_identifier: "test-org",
          dashboard: "dash-1",
          folder: "default",
        }),
      }),
    );
  });

  it("keeps the silent detect-time import — the setup flow's own framing is the user's consent", async () => {
    wrapper = mountCard("linux");
    renderer().vm.$emit("detected", 4);
    await flushPromises();
    expect(importHostMetricsDashboard).toHaveBeenCalledWith("test-org");
    expect(wrapper.find('[data-test="host-drawer-import-confirm"]').exists()).toBe(false);
  });

  it("imports first, then navigates, when the step button is clicked before any import", async () => {
    wrapper = mountCard("linux");
    renderer().vm.$emit("step-action", "view-host-dashboard");
    await flushPromises();
    expect(importHostMetricsDashboard).toHaveBeenCalledWith("test-org");
    expect(router.push).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/dashboards/view",
        query: expect.objectContaining({ dashboard: "dash-1", folder: "default" }),
      }),
    );
  });

  it("does not track dashboard_created for the automatic detect-time import", async () => {
    wrapper = mountCard("linux");
    renderer().vm.$emit("detected", 4);
    await flushPromises();
    expect(importHostMetricsDashboard).toHaveBeenCalled();
    expect(analytics.track).not.toHaveBeenCalled();
  });

  it("tracks dashboard_created when the step button creates the dashboard", async () => {
    wrapper = mountCard("linux");
    renderer().vm.$emit("step-action", "view-host-dashboard");
    await flushPromises();
    expect(analytics.track).toHaveBeenCalledWith("dashboard_created");
  });

  it("does not track dashboard_created when the step button finds it already exists", async () => {
    importHostMetricsDashboard.mockResolvedValue({
      status: "exists",
      dashboardId: "dash-old",
      folderId: "default",
    });
    wrapper = mountCard("linux");
    renderer().vm.$emit("step-action", "view-host-dashboard");
    await flushPromises();
    expect(analytics.track).not.toHaveBeenCalled();
  });

  it("re-resolves the host dashboard after an org switch instead of opening the old org's id", async () => {
    wrapper = mountCard("linux");
    renderer().vm.$emit("detected", 4);
    await flushPromises();
    store.state.selectedOrganization = { identifier: "org-b" };
    importHostMetricsDashboard.mockResolvedValue({
      status: "exists",
      dashboardId: "dash-b",
      folderId: "default",
    });
    renderer().vm.$emit("step-action", "view-host-dashboard");
    await flushPromises();
    expect(importHostMetricsDashboard).toHaveBeenLastCalledWith("org-b");
    expect(router.push).toHaveBeenLastCalledWith({
      path: "/dashboards/view",
      query: { org_identifier: "org-b", dashboard: "dash-b", folder: "default" },
    });
  });

  it("names the RBAC cause when the user-invoked step button hits a 403", async () => {
    importHostMetricsDashboard.mockResolvedValue({
      status: "error",
      kind: "forbidden",
      message: "403",
    });
    wrapper = mountCard("linux");
    renderer().vm.$emit("step-action", "view-host-dashboard");
    await flushPromises();
    const opts = toastMock.mock.calls[0][0];
    expect(opts.message).toBe(t("ingestion.setupCard.hostDashboardImportForbidden"));
    expect(router.push).not.toHaveBeenCalled();
  });

  it("shows the actionable generic copy when the step button import fails otherwise", async () => {
    importHostMetricsDashboard.mockResolvedValue({
      status: "error",
      kind: "generic",
      message: "boom",
    });
    wrapper = mountCard("linux");
    renderer().vm.$emit("step-action", "view-host-dashboard");
    await flushPromises();
    const opts = toastMock.mock.calls[0][0];
    expect(opts.message).toBe(t("ingestion.setupCard.hostDashboardImportFailed"));
    expect(router.push).not.toHaveBeenCalled();
  });
});

describe("DataSourceSetupCard — companion dashboard (NVIDIA GPU) wiring", () => {
  let wrapper: VueWrapper<any>;
  let router: any;

  const mountCard = (slug: string) => {
    const store = createStore({
      state: {
        selectedOrganization: { identifier: "test-org" },
        userInfo: { email: "t@e.com" },
        organizationData: { organizationPasscode: "pc" },
        theme: "light",
      },
    });
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/", component: { template: "<div />" } },
        { path: "/dashboards/view", name: "viewDashboard", component: { template: "<div />" } },
      ],
    });
    vi.spyOn(router, "push");
    return mount(DataSourceSetupCard, {
      props: { slug },
      global: { plugins: [store, router, i18n], stubs: { SetupCardRenderer: rendererStub } },
    });
  };
  const renderer = () => wrapper.findComponent({ name: "SetupCardRenderer" });
  const GPU_TITLE = "GPU Monitoring - NVIDIA";

  beforeEach(() => {
    vi.clearAllMocks();
    credentialMock.ready = true;
    importSetupDashboard.mockResolvedValue({
      status: "created",
      dashboardId: "gpu-1",
      folderId: "default",
    });
  });

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  it("imports the GPU dashboard on detect and toasts with an Open dashboard action", async () => {
    wrapper = mountCard("nvidiaDcgm");
    renderer().vm.$emit("detected", 3);
    await flushPromises();
    expect(importSetupDashboard).toHaveBeenCalledWith(
      "test-org",
      expect.objectContaining({ title: GPU_TITLE }),
    );
    expect(importHostMetricsDashboard).not.toHaveBeenCalled();
    const arg = toastMock.mock.calls[0][0];
    expect(arg.variant).toBe("success");
    expect(arg.message).toContain(GPU_TITLE);
    arg.action.handler();
    expect(router.push).toHaveBeenCalledWith({
      path: "/dashboards/view",
      query: { org_identifier: "test-org", dashboard: "gpu-1", folder: "default" },
    });
  });

  it("stays silent when the detect-time import fails", async () => {
    importSetupDashboard.mockResolvedValue({ status: "error", kind: "generic", message: "x" });
    wrapper = mountCard("nvidiaDcgm");
    renderer().vm.$emit("detected", 3);
    await flushPromises();
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("imports then opens the dashboard from the step button, reusing the id afterwards", async () => {
    wrapper = mountCard("nvidiaDcgm");
    renderer().vm.$emit("step-action", "open-setup-dashboard");
    await flushPromises();
    renderer().vm.$emit("step-action", "open-setup-dashboard");
    await flushPromises();
    expect(importSetupDashboard).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledTimes(2);
    expect(router.push).toHaveBeenLastCalledWith({
      path: "/dashboards/view",
      query: { org_identifier: "test-org", dashboard: "gpu-1", folder: "default" },
    });
  });

  it("re-resolves the dashboard after an org switch instead of opening the old org's id", async () => {
    wrapper = mountCard("nvidiaDcgm");
    renderer().vm.$emit("step-action", "open-setup-dashboard");
    await flushPromises();
    (wrapper.vm.$store as any).state.selectedOrganization = { identifier: "org-b" };
    importSetupDashboard.mockResolvedValue({
      status: "exists",
      dashboardId: "gpu-b",
      folderId: "default",
    });
    renderer().vm.$emit("step-action", "open-setup-dashboard");
    await flushPromises();
    expect(importSetupDashboard).toHaveBeenLastCalledWith("org-b", expect.anything());
    expect(router.push).toHaveBeenLastCalledWith({
      path: "/dashboards/view",
      query: { org_identifier: "org-b", dashboard: "gpu-b", folder: "default" },
    });
  });

  it("names the RBAC cause when the step button hits a 403", async () => {
    importSetupDashboard.mockResolvedValue({ status: "error", kind: "forbidden", message: "" });
    wrapper = mountCard("nvidiaDcgm");
    renderer().vm.$emit("step-action", "open-setup-dashboard");
    await flushPromises();
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: "error",
        message: i18n.global.t("ingestion.setupCard.setupDashboardImportForbidden", {
          name: GPU_TITLE,
        }),
      }),
    );
    expect(router.push).not.toHaveBeenCalled();
  });

  it("ignores the dashboard action on a card without a companion dashboard", async () => {
    wrapper = mountCard("linux");
    renderer().vm.$emit("step-action", "open-setup-dashboard");
    await flushPromises();
    expect(importSetupDashboard).not.toHaveBeenCalled();
  });
});

describe("DataSourceSetupCard — onboarding's tracing answer", () => {
  const mountK8s = (presets?: SetupCardPresets) => {
    const store = createStore({
      state: {
        selectedOrganization: { identifier: "test-org" },
        userInfo: { email: "t@e.com" },
        organizationData: { organizationPasscode: "pc" },
        theme: "light",
      },
    });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/", component: { template: "<div />" } }],
    });
    return mount(DataSourceSetupCard, {
      props: { slug: "kubernetes" },
      global: {
        plugins: [store, router, i18n],
        stubs: { SetupCardRenderer: rendererStub },
        provide: presets ? { [SETUP_CARD_ONBOARDING as symbol]: ref(presets) } : {},
      },
    });
  };
  const instrument = (w: VueWrapper<any>) =>
    w
      .findComponent({ name: "SetupCardRenderer" })
      .props("content")
      .steps.find((s: { id: string }) => s.id === "instrument");

  it("builds the tracing step from onboarding's answer", () => {
    const step = instrument(mountK8s({ traces: "library", languages: ["java"] }));
    expect(step.collapsed).toBeUndefined();
    expect(step.inputs).toBeUndefined();
    expect(step.code.raw).toContain("kubectl annotate namespace my-namespace");
  });

  it("folds the optional step only inside onboarding", () => {
    expect(instrument(mountK8s({ languages: [] })).collapsed).toBe(true);
    const step = instrument(mountK8s());
    expect(step.collapsed).toBe(false);
    expect(step.inputs).toBeUndefined();
  });
});
