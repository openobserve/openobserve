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

vi.mock("@/aws-exports", () => ({
  default: { isEnterprise: "true", isCloud: "false" },
}));

vi.mock("@/services/service_versions", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { services: vi.fn(), openIncident: vi.fn() },
  });
});

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: vi.fn(() => vi.fn()),
}));

vi.mock("@/services/product_analytics", () => ({
  default: { track: vi.fn() },
}));

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import NewIncidentDialog from "./NewIncidentDialog.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import {
  makeNewIncidentSchema,
  newIncidentDefaults,
  type NewIncidentForm,
} from "./NewIncidentDialog.schema";
import serviceVersions from "@/services/service_versions";
import productAnalytics from "@/services/product_analytics";
import { toast } from "@/lib/feedback/Toast/useToast";
import { queryClient } from "@/composables/query/queryClient";
import { incidentKeys } from "@/services/incidents.querykeys";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";

const ODialogStub = {
  name: "ODialog",
  props: {
    open: Boolean,
    title: String,
    formId: String,
    primaryButtonLabel: String,
    secondaryButtonLabel: String,
    persistent: { type: Boolean, default: false },
    showClose: { type: Boolean, default: true },
    primaryButtonDisabled: { type: Boolean, default: false },
  },
  emits: ["update:open", "click:secondary"],
  template: '<div v-if="open" data-test="dialog-stub"><slot /></div>',
};

const row = (service: string, where_key: string) => ({ service, where_key });

const t = (key: string) => key;
const schema = makeNewIncidentSchema(t);
const valid = (overrides: Partial<NewIncidentForm> = {}): NewIncidentForm => ({
  ...newIncidentDefaults(),
  title: "Checkout down",
  service: "checkout",
  ...overrides,
});
const issuesFor = (value: NewIncidentForm) => {
  const result = schema.safeParse(value);
  return result.success ? [] : result.error.issues.map((issue) => issue.path[0]);
};

describe("NewIncidentDialog.schema", () => {
  it("accepts the defaults once title and service are set", () => {
    expect(issuesFor(valid())).toEqual([]);
  });

  it("rejects an empty or blank title, service and place", () => {
    expect(issuesFor(valid({ title: "   " }))).toEqual(["title"]);
    expect(issuesFor(valid({ service: "" }))).toEqual(["service"]);
    expect(issuesFor(valid({ where_key: " " }))).toEqual(["where_key"]);
  });

  it("rejects a link that is not an http(s) URL and allows an empty one", () => {
    expect(issuesFor(valid({ link: "not a url" }))).toEqual(["link"]);
    expect(issuesFor(valid({ link: "ftp://example.com" }))).toEqual(["link"]);
    expect(issuesFor(valid({ link: "https://example.com/inc" }))).toEqual([]);
    expect(issuesFor(valid({ link: "" }))).toEqual([]);
  });

  it("defaults to severity P2 and place default", () => {
    expect(newIncidentDefaults()).toMatchObject({ severity: "P2", where_key: "default" });
  });
});

describe("NewIncidentDialog", () => {
  let wrapper: VueWrapper<any>;

  const mountDialog = (open = true) =>
    mount(NewIncidentDialog, {
      props: { open },
      global: { plugins: [i18n, store], stubs: { ODialog: ODialogStub } },
    });

  const submit = async () => {
    await wrapper.find("form").trigger("submit");
    await vi.waitFor(() => expect(wrapper.vm.form.state.submissionAttempts).toBe(1));
    await vi.waitFor(() => expect(wrapper.vm.form.state.isSubmitting).toBe(false));
    await flushPromises();
  };

  const fill = async (values: Partial<NewIncidentForm>) => {
    for (const [name, value] of Object.entries(values)) wrapper.vm.form.setFieldValue(name, value);
    await flushPromises();
  };

  const choosePlace = async (value: string) => {
    wrapper
      .findAllComponents(OFormSelect)[2]
      .findComponent(OSelect)
      .vm.$emit("update:modelValue", value);
    await flushPromises();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    store.state.selectedOrganization = { identifier: "default" };
    store.state.userInfo = { email: "me@example.com" };
    (serviceVersions.services as any).mockResolvedValue({
      data: {
        services: [
          row("web", "k8s:c1/shop"),
          row("api", "k8s:c1/a"),
          row("api", "k8s:c1/b"),
          row("web", "k8s:c1/shop"),
        ],
        verdict_counts: {},
      },
    });
  });

  afterEach(() => {
    for (const [, params] of (serviceVersions.services as any).mock.calls)
      expect(params.limit).toEqual(expect.any(Number));
    vi.useRealTimers();
    wrapper?.unmount();
    queryClient.clear();
  });

  it("fetches services only while the dialog is open", async () => {
    wrapper = mountDialog(false);
    await flushPromises();
    expect(serviceVersions.services).not.toHaveBeenCalled();

    await wrapper.setProps({ open: true });
    await flushPromises();
    expect(serviceVersions.services).toHaveBeenCalledTimes(1);
    expect(serviceVersions.services).toHaveBeenCalledWith(
      "default",
      { q: undefined, limit: 50 },
      expect.anything(),
    );
  });

  it("asks for the places of the chosen service only", async () => {
    wrapper = mountDialog();
    await flushPromises();
    expect(serviceVersions.services).toHaveBeenCalledTimes(1);

    await fill({ service: "web" });
    expect(serviceVersions.services).toHaveBeenCalledTimes(2);
    expect(serviceVersions.services).toHaveBeenLastCalledWith(
      "default",
      { service: "web", limit: 100 },
      expect.anything(),
    );
  });

  it("searches services by the typed text after a pause", async () => {
    vi.useFakeTimers();
    wrapper = mountDialog();
    await flushPromises();
    const trigger = wrapper.find('[data-test="incident-new-incident-service"] button');
    await trigger.trigger("keydown", { key: "c" });
    await trigger.trigger("keydown", { key: "h" });
    await flushPromises();
    expect(serviceVersions.services).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(serviceVersions.services).toHaveBeenCalledTimes(2);
    expect(serviceVersions.services).toHaveBeenLastCalledWith(
      "default",
      { q: "ch", limit: 50 },
      expect.anything(),
    );
  });

  it("clears the service search when reopened", async () => {
    vi.useFakeTimers();
    wrapper = mountDialog();
    await flushPromises();
    const trigger = wrapper.find('[data-test="incident-new-incident-service"] button');
    await trigger.trigger("keydown", { key: "c" });
    await trigger.trigger("keydown", { key: "h" });
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(serviceVersions.services).toHaveBeenLastCalledWith(
      "default",
      { q: "ch", limit: 50 },
      expect.anything(),
    );

    await wrapper.setProps({ open: false });
    // Drop the cached unfiltered list so reopening has to ask the server again.
    queryClient.clear();
    await wrapper.setProps({ open: true });
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(serviceVersions.services).toHaveBeenLastCalledWith(
      "default",
      { q: undefined, limit: 50 },
      expect.anything(),
    );
  });

  it("lists unique service names, sorted", async () => {
    wrapper = mountDialog();
    await flushPromises();
    expect(wrapper.vm.serviceOptions.map((o: any) => o.value)).toEqual(["api", "web"]);
  });

  it("still works when the services query fails", async () => {
    (serviceVersions.services as any).mockRejectedValue(
      Object.assign(new Error("forbidden"), { isAxiosError: true, response: { status: 403 } }),
    );
    (serviceVersions.openIncident as any).mockResolvedValue({
      data: { incident_id: "i-1", created: true },
    });
    wrapper = mountDialog();
    await flushPromises();
    expect(wrapper.vm.serviceOptions).toEqual([]);

    await fill({ title: "T", service: "typed-service" });
    expect(wrapper.findComponent({ name: "ODialog" }).props("primaryButtonDisabled")).toBe(false);
    await submit();
    expect(serviceVersions.openIncident).toHaveBeenCalledWith(
      "default",
      expect.objectContaining({ service: "typed-service", where_key: "default" }),
    );
  });

  it("prefills the only known place of a picked service", async () => {
    wrapper = mountDialog();
    await flushPromises();
    await fill({ service: "web" });
    expect(wrapper.vm.form.state.values.where_key).toBe("k8s:c1/shop");
    expect(wrapper.vm.placeOptions.map((o: any) => o.value)).toEqual(["k8s:c1/shop"]);
  });

  it("sets the default place for a multi-place or unlisted service", async () => {
    wrapper = mountDialog();
    await flushPromises();
    await fill({ service: "api" });
    expect(wrapper.vm.form.state.values.where_key).toBe("default");
    expect(wrapper.vm.placeOptions.map((o: any) => o.value)).toEqual([
      "k8s:c1/a",
      "k8s:c1/b",
      "default",
    ]);

    await fill({ service: "web" });
    await fill({ service: "brand-new" });
    expect(wrapper.vm.form.state.values.where_key).toBe("default");
  });

  it("does not submit while required fields are empty", async () => {
    wrapper = mountDialog();
    await flushPromises();
    await submit();
    expect(serviceVersions.openIncident).not.toHaveBeenCalled();
  });

  it("sends exactly the incident payload", async () => {
    (serviceVersions.openIncident as any).mockResolvedValue({
      data: { incident_id: "i-1", created: true },
    });
    wrapper = mountDialog();
    await flushPromises();
    await fill({
      title: "  Checkout down  ",
      severity: "P1",
      service: " web ",
      summary: " slow ",
      link: " https://example.com/inc ",
    });
    await submit();

    expect(serviceVersions.openIncident).toHaveBeenCalledWith("default", {
      title: "Checkout down",
      severity: "P1",
      service: "web",
      where_key: "k8s:c1/shop",
      env: "",
      version: "",
      baseline_version: "",
      verdict_key: "",
      summary: "slow",
      link: "https://example.com/inc",
    });
  });

  it("toasts, tracks, refreshes the list, closes and emits the id when created", async () => {
    (serviceVersions.openIncident as any).mockResolvedValue({
      data: { incident_id: "i-1", created: true },
    });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    wrapper = mountDialog();
    await flushPromises();
    await fill({ title: "T", service: "web", severity: "P3" });
    await submit();

    expect(toast).toHaveBeenCalledWith({
      variant: "success",
      message: "Incident created",
    });
    expect(productAnalytics.track).toHaveBeenCalledWith("incident_created", {
      severity: "P3",
      joined: false,
    });
    expect(invalidate).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: incidentKeys.all("default") }),
    );
    expect(wrapper.emitted("update:open")).toEqual([[false]]);
    expect(wrapper.emitted("created")).toEqual([["i-1"]]);
  });

  it("says the incident joined an open one when it was not created", async () => {
    (serviceVersions.openIncident as any).mockResolvedValue({
      data: { incident_id: "i-9", created: false },
    });
    wrapper = mountDialog();
    await flushPromises();
    await fill({ title: "T", service: "web" });
    await submit();

    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: "info",
        message: "Added to the open incident for this service and place",
      }),
    );
    expect(productAnalytics.track).toHaveBeenCalledWith("incident_created", {
      severity: "P2",
      joined: true,
    });
    expect(wrapper.emitted("created")).toEqual([["i-9"]]);
  });

  it("keeps the dialog open with the input and shows the server message on error", async () => {
    (serviceVersions.openIncident as any).mockRejectedValue(
      Object.assign(new Error("boom"), {
        isAxiosError: true,
        response: { data: { message: "Service is required" } },
      }),
    );
    wrapper = mountDialog();
    await flushPromises();
    await fill({ title: "Keep me", service: "web" });
    await submit();

    expect(toast).toHaveBeenCalledWith({ variant: "error", message: "Service is required" });
    expect(wrapper.emitted("update:open")).toBeUndefined();
    expect(wrapper.emitted("created")).toBeUndefined();
    expect(productAnalytics.track).not.toHaveBeenCalled();
    expect(wrapper.vm.form.state.values.title).toBe("Keep me");
    expect(wrapper.find('[data-test="incident-new-incident-dialog"]').exists()).toBe(true);
  });

  it("falls back to the generic message when the error has none", async () => {
    (serviceVersions.openIncident as any).mockRejectedValue(new Error("network"));
    wrapper = mountDialog();
    await flushPromises();
    await fill({ title: "T", service: "web" });
    await submit();

    expect(toast).toHaveBeenCalledWith({
      variant: "error",
      message: "Failed to create the incident",
    });
  });

  it("re-derives the place when the catalog arrives after the service was chosen", async () => {
    let resolve: (value: unknown) => void = () => {};
    (serviceVersions.services as any).mockReturnValue(new Promise((r) => (resolve = r)));
    wrapper = mountDialog();
    await fill({ service: "web" });
    expect(wrapper.vm.form.state.values.where_key).toBe("default");

    resolve({ data: { services: [row("web", "k8s:c1/shop")], verdict_counts: {} } });
    await flushPromises();
    expect(wrapper.vm.form.state.values.where_key).toBe("k8s:c1/shop");
  });

  it("disables Create until the chosen service's places load", async () => {
    let resolve: (value: unknown) => void = () => {};
    (serviceVersions.services as any).mockReturnValue(new Promise((r) => (resolve = r)));
    wrapper = mountDialog();
    const disabled = () =>
      wrapper.findComponent({ name: "ODialog" }).props("primaryButtonDisabled");
    await flushPromises();
    expect(disabled()).toBe(false);
    await fill({ service: "web" });
    expect(disabled()).toBe(true);
    resolve({ data: { services: [row("web", "k8s:c1/shop")], verdict_counts: {} } });
    await flushPromises();
    expect(disabled()).toBe(false);
    expect(wrapper.vm.form.state.values.where_key).toBe("k8s:c1/shop");
  });

  it("keeps a chosen place when the catalog arrives afterwards", async () => {
    let resolve: (value: unknown) => void = () => {};
    (serviceVersions.services as any).mockReturnValue(new Promise((r) => (resolve = r)));
    wrapper = mountDialog();
    await fill({ service: "web" });
    await choosePlace("env:prod");

    resolve({ data: { services: [row("web", "k8s:c1/shop")], verdict_counts: {} } });
    await flushPromises();
    expect(wrapper.vm.form.state.values.where_key).toBe("env:prod");
  });

  it("keeps a place explicitly set to default when the catalog is refetched", async () => {
    wrapper = mountDialog();
    await flushPromises();
    await fill({ service: "web" });
    expect(wrapper.vm.form.state.values.where_key).toBe("k8s:c1/shop");
    await choosePlace("default");

    (serviceVersions.services as any).mockResolvedValue({
      data: {
        services: [row("web", "k8s:c1/shop"), row("cart", "k8s:c1/cart")],
        verdict_counts: {},
      },
    });
    await queryClient.invalidateQueries();
    await flushPromises();
    expect(serviceVersions.services).toHaveBeenCalledTimes(4);
    expect(wrapper.vm.form.state.values.where_key).toBe("default");
  });

  it("keeps a place chosen as default after another place when the catalog arrives", async () => {
    let resolve: (value: unknown) => void = () => {};
    (serviceVersions.services as any).mockReturnValue(new Promise((r) => (resolve = r)));
    wrapper = mountDialog();
    await fill({ service: "web" });
    await choosePlace("env:prod");
    await choosePlace("default");

    resolve({ data: { services: [row("web", "k8s:c1/shop")], verdict_counts: {} } });
    await flushPromises();
    expect(wrapper.vm.form.state.values.where_key).toBe("default");
  });

  it("cannot be dismissed while the incident is being created", async () => {
    let resolve: (value: unknown) => void = () => {};
    (serviceVersions.openIncident as any).mockReturnValue(new Promise((r) => (resolve = r)));
    wrapper = mountDialog();
    await flushPromises();
    const dialog = () => wrapper.findComponent({ name: "ODialog" });
    expect(dialog().props("persistent")).toBe(false);
    expect(dialog().props("showClose")).toBe(true);

    await fill({ title: "T", service: "web" });
    await wrapper.find("form").trigger("submit");
    await vi.waitFor(() => expect(dialog().props("persistent")).toBe(true));
    expect(dialog().props("showClose")).toBe(false);

    resolve({ data: { incident_id: "i-1", created: true } });
    await vi.waitFor(() => expect(dialog().props("persistent")).toBe(false));
    expect(dialog().props("showClose")).toBe(true);
  });

  it("resets the form to its defaults when reopened", async () => {
    wrapper = mountDialog();
    await flushPromises();
    await fill({ title: "Leftover", service: "web", severity: "P1", summary: "x" });
    await wrapper.setProps({ open: false });
    await wrapper.setProps({ open: true });
    await flushPromises();

    expect(wrapper.vm.form.state.values).toEqual(newIncidentDefaults());
  });

  it("sets the trimmed typed value from the service and place selects", async () => {
    wrapper = mountDialog();
    await flushPromises();
    const selects = wrapper.findAllComponents(OFormSelect);
    selects[1].vm.$emit("create", "  my-svc  ");
    await flushPromises();
    expect(wrapper.vm.form.state.values.service).toBe("my-svc");

    selects[2].vm.$emit("create", "  env:prod  ");
    await flushPromises();
    expect(wrapper.vm.form.state.values.where_key).toBe("env:prod");
  });
});
