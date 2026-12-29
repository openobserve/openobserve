import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { nextTick } from "vue";
import i18n from "@/locales";
import { queryClient } from "@/composables/query/queryClient";
import { adminOrgsQuery } from "@/services/organizations.queries";

let uuidSeq = 0;

// Stub route guard and utils before router/component are imported
vi.mock("@/utils/zincutils", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    // minimal overrides used in Quota.vue and router guards
    getImageURL: vi.fn(() => "#"),
    getUUID: vi.fn(() => `uuid-${++uuidSeq}`),
    routeGuard: vi.fn((_to, _from, next) => next()),
  };
});

// Basic DOM/URL mocks similar to reference style
// @ts-expect-error - Partial URL mock for testing
global.URL = global.URL || {};
// @ts-expect-error - Attach functions if missing
if (typeof global.URL.createObjectURL !== "function") {
  // @ts-expect-error
  global.URL.createObjectURL = vi.fn(() => "blob://test");
}
// @ts-expect-error
if (typeof global.URL.revokeObjectURL !== "function") {
  // @ts-expect-error
  global.URL.revokeObjectURL = vi.fn();
}

import router from "@/test/unit/helpers/router";
import store from "@/test/unit/helpers/store";

// Avoid waiting for router.isReady() in tests
// @ts-ignore
router.isReady = () => Promise.resolve();
import Quota from "@/components/iam/quota/Quota.vue";

// JSDOM has no layout, so the real virtualizer renders no option rows; render them all.
vi.mock("@tanstack/vue-virtual", async () => {
  const { computed, unref } = await import("vue");
  return {
    useVirtualizer: (options) =>
      computed(() => {
        const count = unref(options).count;
        return {
          getVirtualItems: () =>
            Array.from({ length: count }, (_, index) => ({
              index,
              key: index,
              start: 0,
              size: 28,
            })),
          getTotalSize: () => count * 28,
          scrollToIndex: () => {},
          measureElement: () => {},
        };
      }),
  };
});

vi.mock("@/services/organizations", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      get_admin_org: vi.fn(async () => ({
        data: {
          data: [
            { name: "Org A", identifier: "org_a" },
            { name: "Org A", identifier: "OrgX" },
          ],
        },
      })),
    },
  });
});
vi.mock("@/services/iam", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    getRoles: vi.fn(async () => ({ data: ["reader", "member"] })),
  });
});

// Mock toast — Quota.vue notifies via toast(), not a legacy notify plugin
const mockToast = vi.hoisted(() => vi.fn(() => vi.fn())); // toast returns a dismiss fn
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: mockToast,
}));
vi.mock("@/services/rate_limit", () => ({
  default: {
    update_batch: vi.fn(async () => ({ status: 200, data: { message: "Saved" } })),
    download_template: vi.fn(async () => ({ status: 200, data: { some: "json" } })),
    upload_template: vi.fn(async () => ({ status: 200, data: { message: "Uploaded" } })),
  },
}));
vi.mock("@/composables/useRateLimiter", () => {
  const getApiLimitsByOrganization = vi.fn(async () => [
    { module_name: "module_1", list: 10, get: 20, create: 30, update: 40, delete: 50 },
    { module_name: "module_2", list: 10, get: "-", create: "-", update: 5, delete: 1 },
  ]);
  const getRoleLimitsByOrganization = vi.fn(async (_org, role) => [
    {
      module_name: "module_1",
      list: role === "member" ? 22 : 11,
      get: 21,
      create: 31,
      update: 41,
      delete: 51,
    },
  ]);
  const getModulesToDisplay = vi.fn(async () => [
    { label: "module_1", value: "module_1" },
    { label: "module_2", value: "module_2" },
  ]);
  return {
    default: () => ({
      getApiLimitsByOrganization,
      getRoleLimitsByOrganization,
      getModulesToDisplay,
    }),
  };
});

const { default: orgSvc } = await import("@/services/organizations");
const { default: rateSvc } = await import("@/services/rate_limit");
const { default: useRateLimiter } = await import("@/composables/useRateLimiter");
const iamSvc = await import("@/services/iam");

const mountQuota = async (routeQuery = {}) => {
  // ensure required store shape
  store.state.modulesToDisplay = store.state.modulesToDisplay || {};
  store.state.organizations = [{ name: "Org A", identifier: "org_a" }];
  store.state.theme = store.state.theme || "light";

  await router.push({ name: "quota", query: routeQuery });
  await router.isReady();
  await flushPromises();

  return mount(Quota, {
    attachTo: document.body,
    global: {
      plugins: [i18n, router, store],
      stubs: {
        QueryEditor: { template: '<div data-test="query-editor-stub" />' },
        ConfirmDialog: {
          props: ["modelValue", "title", "message"],
          template: '<div class="confirm-dialog-stub" />',
        },
        NoOrganizationSelected: { template: '<div data-test="no-org-selected" />' },
        NoData: { template: '<div data-test="no-data" />' },
        AppTabs: { template: "<div />" },
        Pagination: { template: '<div data-test="pagination-stub" />' },
      },
    },
  });
};

describe("Quota targets", () => {
  it("requests no organizations or rate limits from the meta org while another org is selected", async () => {
    const identifier = store.state.selectedOrganization.identifier;
    store.state.selectedOrganization.identifier = "acme";
    orgSvc.get_admin_org.mockClear();
    useRateLimiter().getApiLimitsByOrganization.mockClear();
    try {
      const wrapper = await mountQuota();
      await flushPromises();
      expect(orgSvc.get_admin_org).not.toHaveBeenCalled();
      expect(useRateLimiter().getApiLimitsByOrganization).not.toHaveBeenCalled();
      expect(wrapper.vm.selectedOrganization).toBeNull();
      wrapper.unmount();
    } finally {
      store.state.selectedOrganization.identifier = identifier;
    }
  });

  it("loads no rate limits from a warm meta org directory while another org is selected", async () => {
    const identifier = store.state.selectedOrganization.identifier;
    store.state.selectedOrganization.identifier = "acme";
    queryClient.setQueryData(adminOrgsQuery("_meta").queryKey, [
      { name: "Org A", identifier: "org_a" },
    ]);
    orgSvc.get_admin_org.mockClear();
    useRateLimiter().getApiLimitsByOrganization.mockClear();
    try {
      const wrapper = await mountQuota();
      await flushPromises();
      expect(orgSvc.get_admin_org).not.toHaveBeenCalled();
      expect(useRateLimiter().getApiLimitsByOrganization).not.toHaveBeenCalled();
      expect(wrapper.vm.selectedOrganization).toBeNull();
      wrapper.unmount();
    } finally {
      store.state.selectedOrganization.identifier = identifier;
    }
  });

  it("searches outside the user's organizations by name and ID, preserves case and saves to that target", async () => {
    const wrapper = await mountQuota();
    await flushPromises();
    await wrapper.get('[data-test="quota-org-trigger"]').trigger("click");
    await flushPromises();
    const search = document.querySelector('[data-test="quota-org-search"]');
    const option = (id) =>
      document.querySelector(`[data-test="quota-org-option"][data-test-value="${id}"]`);
    for (const term of ["org a", "orgx"]) {
      search.value = term;
      search.dispatchEvent(new Event("input", { bubbles: true }));
      await flushPromises();
      expect(option("OrgX").textContent).toContain("OrgX");
      expect(Boolean(option("org_a"))).toBe(term === "org a");
    }
    option("OrgX").click();
    await flushPromises();
    expect(router.currentRoute.value.query.quota_org).toBe("OrgX");
    expect(useRateLimiter().getApiLimitsByOrganization).toHaveBeenLastCalledWith("OrgX", "second");
    wrapper.vm.changedValues = { module_1: { list: 32 } };
    await wrapper.vm.saveChanges();
    expect(rateSvc.update_batch).toHaveBeenLastCalledWith(
      "OrgX",
      { module_1: { list: 32 } },
      "module",
      undefined,
      "second",
    );
    wrapper.unmount();
  });

  it("restores the selected organization and uses its quota roles for reads and writes", async () => {
    const wrapper = await mountQuota({ quota_org: "OrgX" });
    await flushPromises();
    expect(wrapper.vm.selectedOrganization.label).toContain("Org A");
    await wrapper.vm.updateActiveTab("role-limits");
    await flushPromises();
    expect(iamSvc.getRoles).toHaveBeenLastCalledWith("_meta", { targetOrg: "OrgX" });
    await wrapper.vm.triggerExpand(wrapper.vm.rolesLimitRows[0]);
    expect(useRateLimiter().getRoleLimitsByOrganization).toHaveBeenLastCalledWith(
      "OrgX",
      "reader",
      "second",
    );
    wrapper.vm.changedValues = { module_1: { list: 31 } };
    await wrapper.vm.saveChanges();
    expect(rateSvc.update_batch).toHaveBeenLastCalledWith(
      "OrgX",
      { module_1: { list: 31 } },
      "role",
      "reader",
      "second",
    );
    wrapper.unmount();
  });

  it("retains global rules only on the API tab", async () => {
    const wrapper = await mountQuota({ quota_org: "global_rules" });
    await flushPromises();
    expect(wrapper.vm.selectedOrganization.value).toBe("global_rules");
    await wrapper.vm.updateActiveTab("role-limits");
    await flushPromises();
    expect(wrapper.vm.organizationToDisplay.some((o) => o.value === "global_rules")).toBe(false);
    expect(router.currentRoute.value.query.quota_org).toBe("org_a");
    expect(iamSvc.getRoles).toHaveBeenLastCalledWith("_meta", { targetOrg: "org_a" });
    wrapper.unmount();
  });

  it("reserves global targets only in Quotas and rejects ambiguous tenant links", async () => {
    const directory = [
      { identifier: "Global_Rules", name: "Mixed case" },
      { identifier: "global_rules", name: "Exact" },
      { identifier: ".*", name: "Wildcard" },
      { identifier: "OrgX", name: "Global_Rules" },
    ];
    orgSvc.get_admin_org.mockResolvedValueOnce({ data: { data: directory } });
    useRateLimiter().getApiLimitsByOrganization.mockClear();
    rateSvc.update_batch.mockClear();
    const wrapper = await mountQuota({ quota_org: "Global_Rules" });
    await flushPromises();
    expect(wrapper.vm.selectedOrganization).toBeNull();
    expect(wrapper.vm.organizationToDisplay.map(({ value }) => value)).toEqual([
      "global_rules",
      "OrgX",
    ]);
    await wrapper.vm.handleOrgSelect(".*");
    await flushPromises();
    expect(wrapper.vm.selectedOrganization).toBeNull();
    expect(useRateLimiter().getApiLimitsByOrganization).not.toHaveBeenCalled();
    expect(await wrapper.vm.saveChanges()).toBe(false);
    expect(rateSvc.update_batch).not.toHaveBeenCalled();
    await wrapper.vm.handleOrgSelect("global_rules");
    await flushPromises();
    expect(wrapper.vm.selectedOrganization.label).toBe(i18n.global.t("iam.quotaPage.globalRules"));
    expect(useRateLimiter().getApiLimitsByOrganization).toHaveBeenCalledWith(
      "global_rules",
      "second",
    );
    wrapper.vm.changedValues = { module_1: { list: 7 } };
    await wrapper.vm.saveChanges();
    expect(rateSvc.update_batch).toHaveBeenCalledWith(
      "global_rules",
      { module_1: { list: 7 } },
      "module",
      undefined,
      "second",
    );
    wrapper.vm.updateActiveTab("role-limits");
    await flushPromises();
    expect(wrapper.vm.organizationToDisplay.map(({ value }) => value)).toEqual(["OrgX"]);
    expect(iamSvc.getRoles).toHaveBeenLastCalledWith("_meta", { targetOrg: "OrgX" });
    const { queryClient } = await import("@/composables/query/queryClient");
    const { adminOrgsQuery } = await import("@/services/organizations.queries");
    expect(queryClient.getQueryData(adminOrgsQuery("_meta").queryKey)).toEqual(directory);
    wrapper.unmount();
  });

  it("does not refresh a disposed view after its pending save finishes", async () => {
    const wrapper = await mountQuota({ quota_org: "OrgX" });
    await flushPromises();
    const pending = Promise.withResolvers();
    rateSvc.update_batch.mockReturnValueOnce(pending.promise);
    wrapper.vm.changedValues = { module_1: { list: 7 } };
    const saving = wrapper.vm.saveChanges();
    wrapper.unmount();
    const current = await mountQuota({ quota_org: "OrgX" });
    await flushPromises();
    useRateLimiter().getApiLimitsByOrganization.mockClear();
    pending.resolve({ status: 200, data: { message: "Saved" } });
    await saving;
    expect(useRateLimiter().getApiLimitsByOrganization).not.toHaveBeenCalled();
    current.unmount();
  });

  it.each(["module", "role"])(
    "reloads %s limits when returning to an interval saved while away",
    async (scope) => {
      const openTarget = async () => {
        const wrapper = await mountQuota({ quota_org: "OrgX" });
        await flushPromises();
        if (scope === "role") {
          wrapper.vm.updateActiveTab("role-limits");
          await flushPromises();
          await wrapper.vm.triggerExpand(wrapper.vm.rolesLimitRows[0]);
        }
        return wrapper;
      };
      const read =
        scope === "role"
          ? useRateLimiter().getRoleLimitsByOrganization
          : useRateLimiter().getApiLimitsByOrganization;
      const old = [{ module_name: "module_1", list: 7, get: 2 }];
      const first = await openTarget();
      read.mockResolvedValueOnce(old);
      await first.vm.updateTimeUnit("minute");
      const pending = Promise.withResolvers();
      rateSvc.update_batch.mockReturnValueOnce(pending.promise);
      first.vm.changedValues = { module_1: { list: 41 } };
      const saving = first.vm.saveChanges();
      first.unmount();
      pending.resolve({ status: 200, data: { message: "Saved" } });
      await saving;
      const current = await openTarget();
      read.mockClear();
      read.mockResolvedValueOnce([{ module_name: "module_1", list: 41, get: 2 }]);
      await current.vm.updateTimeUnit("minute");
      current.vm.updateActiveType("json");
      expect(read).toHaveBeenCalledWith(
        ...(scope === "role" ? ["OrgX", "reader", "minute"] : ["OrgX", "minute"]),
      );
      expect(JSON.parse(current.vm.jsonStrToDisplay).module_1.list).toBe(41);
      current.unmount();
    },
  );

  it("shows the uploaded API limits after a template upload", async () => {
    const wrapper = await mountQuota({ quota_org: "OrgX" });
    await flushPromises();
    const read = useRateLimiter().getApiLimitsByOrganization;
    read.mockResolvedValueOnce([{ module_name: "module_1", list: 99, get: 2 }]);
    wrapper.vm.uploadedRules = [];
    await wrapper.vm.uploadTemplate();
    await flushPromises();
    expect(rateSvc.upload_template).toHaveBeenCalledWith("OrgX", []);
    expect(wrapper.vm.apiLimitsRows[0].list).toBe(99);
    wrapper.unmount();
  });

  it("does not fall back to memberships or a URL target on directory denial", async () => {
    orgSvc.get_admin_org.mockRejectedValueOnce({ response: { status: 403 } });
    const wrapper = await mountQuota({ quota_org: "OrgX" });
    await flushPromises();
    expect(wrapper.vm.organizations).toEqual([]);
    expect(wrapper.vm.selectedOrganization).toBeNull();
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    wrapper.unmount();
  });

  it("does not carry API rows or JSON edits to a new target, including URL navigation", async () => {
    const wrapper = await mountQuota();
    await flushPromises();
    const pending = Promise.withResolvers();
    useRateLimiter().getApiLimitsByOrganization.mockReturnValueOnce(pending.promise);
    wrapper.vm.updateActiveType("json");
    wrapper.vm.editTableWithInput();
    await nextTick();
    expect(wrapper.get('[data-test="quota-org-trigger"]').attributes("disabled")).toBeDefined();
    wrapper.vm.cancelChanges();
    const selecting = wrapper.vm.handleOrgSelect("OrgX");
    await flushPromises();
    expect(wrapper.vm.jsonStrToDisplay).toBe("");
    expect(wrapper.vm.apiLimitsRows).toEqual([]);
    await router.push({ name: "quota", query: { quota_org: "org_a" } });
    await flushPromises();
    pending.resolve([{ module_name: "old" }]);
    await selecting;
    expect(wrapper.vm.selectedOrganization.value).toBe("org_a");
    expect(wrapper.vm.apiLimitsRows[0].module_name).toBe("module_1");
    wrapper.unmount();
  });

  it("ignores a save response after navigation to a different target", async () => {
    const wrapper = await mountQuota();
    await flushPromises();
    const pending = Promise.withResolvers();
    rateSvc.update_batch.mockReturnValueOnce(pending.promise);
    wrapper.vm.editTableWithInput();
    wrapper.vm.changedValues = { module_1: { list: 8 } };
    const saving = wrapper.vm.saveChanges();
    await router.push({ name: "quota", query: { quota_org: "OrgX" } });
    await flushPromises();
    expect(wrapper.vm.changedValues).toEqual({});
    wrapper.vm.editTableWithInput();
    wrapper.vm.changedValues = { module_1: { list: 42 } };
    pending.resolve({ status: 200, data: { message: "Saved" } });
    await saving;
    expect(wrapper.vm.changedValues).toEqual({ module_1: { list: 42 } });
    expect(wrapper.vm.editTable).toBe(true);
    wrapper.unmount();
  });

  it("clears the old role and ignores its late limits when the new role list fails", async () => {
    const wrapper = await mountQuota();
    await flushPromises();
    await wrapper.vm.updateActiveTab("role-limits");
    await flushPromises();
    const pending = Promise.withResolvers();
    useRateLimiter().getRoleLimitsByOrganization.mockReturnValueOnce(pending.promise);
    const expanding = wrapper.vm.triggerExpand(wrapper.vm.rolesLimitRows[0]);
    iamSvc.getRoles.mockRejectedValueOnce({ response: { status: 403 } });
    mockToast.mockClear();
    await wrapper.vm.handleOrgSelect("OrgX");
    await flushPromises();
    pending.resolve([{ module_name: "old" }]);
    await expanding;
    expect(wrapper.vm.rolesLimitRows).toEqual([]);
    expect(wrapper.vm.expandedRow).toBeFalsy();
    expect(wrapper.vm.roleLevelModuleRows).toEqual([]);
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    wrapper.unmount();
  });

  it("loads API categories for an organization ID matching an Object.prototype key", async () => {
    orgSvc.get_admin_org.mockResolvedValueOnce({
      data: { data: [{ identifier: "constructor", name: "Constructor Org" }] },
    });
    store.state.modulesToDisplay = {};
    useRateLimiter().getModulesToDisplay.mockClear();
    const wrapper = await mountQuota({ quota_org: "constructor" });
    await flushPromises();
    await wrapper.vm.updateActiveTab("role-limits");
    await flushPromises();
    expect(useRateLimiter().getModulesToDisplay).toHaveBeenCalledWith("constructor");
    expect(wrapper.vm.apiCategories).toEqual([
      { label: "module_1", value: "module_1" },
      { label: "module_2", value: "module_2" },
    ]);
    wrapper.unmount();
  });
});

describe("Quota confirmation targets", () => {
  const expandButtons = (wrapper) => wrapper.findAll('button[data-test^="o2-table-expand-"]');
  const editReader = async () => {
    const wrapper = await mountQuota({ quota_org: "OrgX" });
    await flushPromises();
    wrapper.vm.updateActiveTab("role-limits");
    await flushPromises();
    await expandButtons(wrapper)[0].trigger("click");
    await flushPromises();
    wrapper.vm.editTableWithInput();
    wrapper.vm.changedValues = { module_1: { list: 53 } };
    rateSvc.update_batch.mockClear();
    return wrapper;
  };

  it.each(["save", "discard"])(
    "loads the next role after %s and writes only its own changes",
    async (action) => {
      const wrapper = await editReader();
      await expandButtons(wrapper)[1].trigger("click");
      expect(wrapper.vm.showConfirmDialogRowSwitch).toBe(true);
      if (action === "save") {
        await wrapper.vm.saveChangesAndRoleSwitch();
        expect(rateSvc.update_batch).toHaveBeenCalledWith(
          "OrgX",
          { module_1: { list: 53 } },
          "role",
          "reader",
          "second",
        );
      } else {
        await wrapper.vm.discardChangesRoleSwitch();
        expect(rateSvc.update_batch).not.toHaveBeenCalled();
      }
      await flushPromises();
      expect(wrapper.vm.changedValues).toEqual({});
      expect(wrapper.vm.editTable).toBe(false);
      expect(expandButtons(wrapper)[1].attributes("aria-expanded")).toBe("true");
      expect(wrapper.vm.filteredRoleLevelModuleRows[0].list).toBe(22);
      wrapper.vm.editTableWithInput();
      wrapper.vm.changedValues = { module_1: { get: 24 } };
      await wrapper.vm.saveChanges();
      expect(rateSvc.update_batch).toHaveBeenLastCalledWith(
        "OrgX",
        { module_1: { get: 24 } },
        "role",
        "member",
        "second",
      );
      wrapper.unmount();
    },
  );

  it("does not let the table switch roles during a pending save", async () => {
    const wrapper = await editReader();
    const pending = Promise.withResolvers();
    rateSvc.update_batch.mockReturnValueOnce(pending.promise);
    const saving = wrapper.vm.saveChanges();
    await nextTick();
    expect(expandButtons(wrapper)).toHaveLength(0);
    pending.reject(new Error("rejected"));
    await saving;
    await flushPromises();
    expect(expandButtons(wrapper)[0].attributes("aria-expanded")).toBe("true");
    expect(wrapper.vm.changedValues).toEqual({ module_1: { list: 53 } });
    wrapper.unmount();
  });

  it("keeps the original role expanded with its draft if the confirmed save fails", async () => {
    const wrapper = await editReader();
    await expandButtons(wrapper)[1].trigger("click");
    rateSvc.update_batch.mockRejectedValueOnce(new Error("Save failed"));
    await wrapper.vm.saveChangesAndRoleSwitch();
    await flushPromises();
    expect(expandButtons(wrapper)[0].attributes("aria-expanded")).toBe("true");
    expect(expandButtons(wrapper)[1].attributes("aria-expanded")).toBe("false");
    expect(wrapper.vm.editTable).toBe(true);
    expect(wrapper.vm.changedValues).toEqual({ module_1: { list: 53 } });
    expect(wrapper.vm.filteredRoleLevelModuleRows[0].list).toBe(11);
    wrapper.unmount();
  });

  it.each(["role", "tab", "type"])(
    "cancels pending %s switches when navigating to another organization",
    async (kind) => {
      const wrapper = await editReader();
      if (kind === "role") await expandButtons(wrapper)[1].trigger("click");
      if (kind === "tab") wrapper.vm.updateActiveTab("api-limits");
      if (kind === "type") wrapper.vm.updateActiveType("json");
      const confirmations = () => [
        wrapper.vm.showConfirmDialogRowSwitch,
        wrapper.vm.showConfirmDialogTabSwitch,
        wrapper.vm.showConfirmDialogTypeSwitch,
      ];
      expect(confirmations().filter(Boolean)).toHaveLength(1);
      await router.push({ name: "quota", query: { quota_org: "org_a" } });
      await flushPromises();
      expect(confirmations().some(Boolean)).toBe(false);
      expect(wrapper.vm.nextTab).toBeNull();
      expect(wrapper.vm.nextType).toBeNull();
      expect(wrapper.vm.toBeExpandedRow).toBeNull();
      await wrapper.vm.saveChangesAndTabSwitch();
      await wrapper.vm.saveChangesAndTypeSwitch();
      await wrapper.vm.saveChangesAndRoleSwitch();
      await wrapper.vm.discardChangesRoleSwitch();
      expect(rateSvc.update_batch).not.toHaveBeenCalled();
      expect(wrapper.vm.selectedOrganization.value).toBe("org_a");
      wrapper.unmount();
    },
  );

  it("does not apply a pending role save or switch after an organization change", async () => {
    const wrapper = await editReader();
    await expandButtons(wrapper)[1].trigger("click");
    const pending = Promise.withResolvers();
    rateSvc.update_batch.mockReturnValueOnce(pending.promise);
    const saving = wrapper.vm.saveChangesAndRoleSwitch();
    await router.push({ name: "quota", query: { quota_org: "org_a" } });
    await flushPromises();
    pending.resolve({ status: 200, data: { message: "Saved" } });
    await saving;
    expect(wrapper.vm.expandedRow).toBeFalsy();
    expect(wrapper.vm.showConfirmDialogRowSwitch).toBe(false);
    expect(wrapper.vm.changedValues).toEqual({});
    expect(rateSvc.update_batch).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });
});

describe("Quota editor transitions", () => {
  const emitTab = async (wrapper, control, value) => {
    wrapper.getComponent(`[data-test="${control}"]`).vm.$emit("update:activeTab", value);
    await flushPromises();
  };
  const editorTab = (wrapper, value) => emitTab(wrapper, "table-json-type-selection-tabs", value);
  const startJson = async (scope) => {
    const wrapper = await mountQuota({ quota_org: "OrgX" });
    await flushPromises();
    if (scope === "role") {
      await emitTab(wrapper, "quota-tabs", "role-limits");
      await wrapper.vm.triggerExpand(wrapper.vm.rolesLimitRows[0]);
    }
    await editorTab(wrapper, "json");
    expect(wrapper.vm.activeType).toBe("json");
    rateSvc.update_batch.mockClear();
    return wrapper;
  };
  const draft = { module_1: { list: 123 } };
  const editJson = async (wrapper, text = JSON.stringify(draft)) => {
    wrapper.vm.editTableWithInput();
    await nextTick();
    wrapper.getComponent('[data-test="json-view-roles-editor"]').vm.$emit("update:query", text);
    await nextTick();
  };

  it("keeps a failed member table edit from reopening reader JSON", async () => {
    const wrapper = await startJson("role");
    expect(JSON.parse(wrapper.vm.jsonStrToDisplay).module_1.list).toBe(11);
    await editorTab(wrapper, "table");
    await wrapper.vm.triggerExpand(wrapper.vm.rolesLimitRows[1]);
    wrapper.vm.editTableWithInput();
    wrapper.vm.changedValues = { module_1: { list: "" } };
    await editorTab(wrapper, "json");
    expect(wrapper.vm.showConfirmDialogTypeSwitch).toBe(true);
    await wrapper.vm.saveChangesAndTypeSwitch();
    expect(wrapper.vm.activeType).toBe("table");
    expect(wrapper.vm.editTable).toBe(true);
    expect(wrapper.vm.changedValues).toEqual({ module_1: { list: "" } });
    expect(wrapper.vm.jsonStrToDisplay).toBe("");
    expect(rateSvc.update_batch).not.toHaveBeenCalled();
    await editorTab(wrapper, "json");
    wrapper.vm.discardChangesTypeSwitch();
    expect(JSON.parse(wrapper.vm.jsonStrToDisplay).module_1.list).toBe(22);
    wrapper.unmount();
  });

  it.each(["module", "role"])(
    "saves the %s JSON payload before switching to the table",
    async (scope) => {
      const wrapper = await startJson(scope);
      await editJson(wrapper);
      await editorTab(wrapper, "table");
      expect(wrapper.vm.showConfirmDialogTypeSwitch).toBe(true);
      await wrapper.vm.saveChangesAndTypeSwitch();
      expect(rateSvc.update_batch).toHaveBeenCalledWith(
        "OrgX",
        draft,
        scope,
        scope === "role" ? "reader" : undefined,
        "second",
      );
      expect(wrapper.vm.activeType).toBe("table");
      expect(wrapper.vm.editTable).toBe(false);
      wrapper.unmount();
    },
  );

  it.each(["module", "role"])(
    "retains a rejected %s JSON draft in the originating editor",
    async (scope) => {
      const wrapper = await startJson(scope);
      await editJson(wrapper);
      await editorTab(wrapper, "table");
      rateSvc.update_batch.mockRejectedValueOnce(new Error("rejected"));
      await wrapper.vm.saveChangesAndTypeSwitch();
      expect(wrapper.vm.activeType).toBe("json");
      expect(wrapper.vm.jsonStrToDisplay).toBe(JSON.stringify(draft));
      expect(wrapper.vm.editTable).toBe(true);
      wrapper.vm.cancelChanges();
      expect(JSON.parse(wrapper.vm.jsonStrToDisplay).module_1.list).toBe(
        scope === "role" ? 11 : 10,
      );
      wrapper.unmount();
    },
  );

  it("does not submit invalid JSON or discard it on a tab or interval switch", async () => {
    const wrapper = await startJson("role");
    await editJson(wrapper, "{");
    await emitTab(wrapper, "time-unit-tabs", "minute");
    expect(wrapper.vm.activeTimeUnit).toBe("second");
    await emitTab(wrapper, "quota-tabs", "api-limits");
    expect(wrapper.vm.showConfirmDialogTabSwitch).toBe(true);
    await wrapper.vm.saveChangesAndTabSwitch();
    expect(wrapper.vm.activeTab).toBe("role-limits");
    expect(wrapper.vm.jsonStrToDisplay).toBe("{");
    expect(rateSvc.update_batch).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("saves API JSON for the original tab and interval before opening roles", async () => {
    const wrapper = await startJson("module");
    await editJson(wrapper);
    await emitTab(wrapper, "quota-tabs", "role-limits");
    await wrapper.vm.saveChangesAndTabSwitch();
    expect(rateSvc.update_batch).toHaveBeenCalledWith("OrgX", draft, "module", undefined, "second");
    expect(wrapper.vm.activeTab).toBe("role-limits");
    expect(wrapper.vm.activeType).toBe("table");
    wrapper.unmount();
  });

  it("clears the former interval's rows and JSON while the next interval loads", async () => {
    const wrapper = await startJson("role");
    const pending = Promise.withResolvers();
    useRateLimiter().getRoleLimitsByOrganization.mockReturnValueOnce(pending.promise);
    await emitTab(wrapper, "time-unit-tabs", "minute");
    expect(wrapper.vm.roleLevelModuleRows).toEqual([]);
    expect(wrapper.vm.jsonStrToDisplay).toBe("");
    pending.resolve([{ module_name: "module_1", list: 73 }]);
    await flushPromises();
    expect(JSON.parse(wrapper.vm.jsonStrToDisplay).module_1.list).toBe(73);
    wrapper.unmount();
  });
});

describe("Quota API limits table", () => {
  it("declares its columns before an organization is chosen", async () => {
    const wrapper = await mountQuota();
    wrapper.vm.selectedOrganization = null;
    expect(wrapper.vm.generateColumns().length).toBeGreaterThan(0);
    wrapper.unmount();
  });
});

describe("Quota role limits tab under a locked rbac license", () => {
  it("keeps the tab, shows the denied state and skips the roles fetch", async () => {
    const saved = store.state.zoConfig;
    store.state.zoConfig = { ...saved, features: { rbac: "locked" } };
    const wrapper = await mountQuota();
    const tab = wrapper.vm.tabs.find((t) => t.value === "role-limits");
    expect(tab).toBeDefined();
    expect(tab.tooltipLabel).toContain("Locked");

    iamSvc.getRoles.mockClear();
    await wrapper.vm.updateActiveTab("role-limits");
    await flushPromises();
    expect(iamSvc.getRoles).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="quota-role-limits-license-denied"]').exists()).toBe(true);
    wrapper.unmount();
    store.state.zoConfig = saved;
  });
});

describe("Quota opened on a tab by Command K", () => {
  it("opens Role Limits when the page loads with quota_tab", async () => {
    const wrapper = await mountQuota({
      quota_org: "OrgX",
      quota_tab: "role-limits",
      palette_intent: "n1",
    });
    await flushPromises();
    expect(wrapper.vm.activeTab).toBe("role-limits");
    expect(iamSvc.getRoles).toHaveBeenLastCalledWith("_meta", { targetOrg: "OrgX" });
    wrapper.unmount();
  });

  it("switches to Role Limits on a pick made while the page is open", async () => {
    const wrapper = await mountQuota({ quota_org: "OrgX" });
    await flushPromises();
    expect(wrapper.vm.activeTab).toBe("api-limits");
    await router.push({
      name: "quota",
      query: { quota_org: "OrgX", quota_tab: "role-limits", palette_intent: "n2" },
    });
    await flushPromises();
    expect(wrapper.vm.activeTab).toBe("role-limits");
    wrapper.unmount();
  });

  it("switches back to API Limits on a pick of that tab", async () => {
    const wrapper = await mountQuota({
      quota_org: "OrgX",
      quota_tab: "role-limits",
      palette_intent: "n1",
    });
    await flushPromises();
    await router.push({
      name: "quota",
      query: { quota_org: "OrgX", quota_tab: "api-limits", palette_intent: "n4" },
    });
    await flushPromises();
    expect(wrapper.vm.activeTab).toBe("api-limits");
    wrapper.unmount();
  });

  it("drops quota_tab from the URL once it has applied it", async () => {
    const wrapper = await mountQuota({
      quota_org: "OrgX",
      quota_tab: "role-limits",
      palette_intent: "n5",
    });
    await flushPromises();
    expect(wrapper.vm.activeTab).toBe("role-limits");
    expect(router.currentRoute.value.query.quota_tab).toBeUndefined();
    await router.push({
      name: "quota",
      query: { quota_org: "OrgX", quota_tab: "api-limits", palette_intent: "n6" },
    });
    await flushPromises();
    expect(wrapper.vm.activeTab).toBe("api-limits");
    expect(router.currentRoute.value.query.quota_tab).toBeUndefined();
    wrapper.unmount();
  });

  it("applies Role Limits only once the organizations are listed", async () => {
    queryClient.removeQueries({ queryKey: adminOrgsQuery("_meta").queryKey });
    let release;
    orgSvc.get_admin_org.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              data: {
                data: [
                  { name: "Org A", identifier: "org_a" },
                  { name: "Org A", identifier: "OrgX" },
                ],
              },
            });
        }),
    );
    const wrapper = await mountQuota({
      quota_org: "global_rules",
      quota_tab: "role-limits",
      palette_intent: "n7",
    });
    await flushPromises();
    expect(wrapper.vm.activeTab).toBe("api-limits");
    release();
    await flushPromises();
    expect(wrapper.vm.activeTab).toBe("role-limits");
    expect(wrapper.vm.selectedOrganization.value).toBe("org_a");
    expect(router.currentRoute.value.query.quota_org).toBe("org_a");
    expect(router.currentRoute.value.query.quota_tab).toBeUndefined();
    wrapper.unmount();
  });

  it("stays on API Limits where the rbac license hides the tab", async () => {
    const saved = store.state.zoConfig;
    store.state.zoConfig = { ...saved, features: { rbac: "hidden" } };
    const wrapper = await mountQuota({ quota_tab: "role-limits", palette_intent: "n3" });
    await flushPromises();
    expect(wrapper.vm.activeTab).toBe("api-limits");
    wrapper.unmount();
    store.state.zoConfig = saved;
  });
});

const placeCaretAtEnd = (el) => {
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
};

// jsdom does not type, so do the caret move a browser makes after inserting a character.
const typeChar = async (el, ch) => {
  const sel = window.getSelection();
  let text = el.firstChild;
  if (!text) {
    text = document.createTextNode("");
    el.appendChild(text);
  }
  const offset =
    sel.anchorNode === text ? sel.anchorOffset : sel.anchorNode === el ? 0 : text.length;
  text.insertData(offset, ch);
  const range = document.createRange();
  range.setStart(text, offset + 1);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
};

const typeIntoCell = async (el, digits) => {
  el.setAttribute("tabindex", "0");
  el.focus();
  el.textContent = "";
  el.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  placeCaretAtEnd(el);
  for (const [i, ch] of [...digits].entries()) {
    await typeChar(el, ch);
    const sel = window.getSelection();
    expect(el.textContent.trim()).toBe(digits.slice(0, i + 1));
    expect(el.contains(sel.anchorNode)).toBe(true);
    const end =
      sel.anchorNode.nodeType === Node.TEXT_NODE ? sel.anchorNode.length : el.childNodes.length;
    expect(sel.anchorOffset).toBe(end);
  }
};

describe("Quota limit cells in edit mode", () => {
  // jsdom has no innerText, which the cells' input handlers read
  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, "innerText", {
      configurable: true,
      get() {
        return this.textContent;
      },
    });
  });

  afterAll(() => {
    delete HTMLElement.prototype.innerText;
  });

  it("keeps the caret at the end while digits are typed into an API limit cell", async () => {
    const wrapper = await mountQuota();
    await flushPromises();
    wrapper.vm.editTableWithInput();
    await nextTick();
    await flushPromises();

    const cell = wrapper.find(".editable-cell");
    expect(cell.exists()).toBe(true);
    await typeIntoCell(cell.element, "300");

    expect(cell.element.textContent.trim()).toBe("300");
    expect(wrapper.vm.changedValues.module_1.list).toBe(300);
    wrapper.unmount();
  });

  it("keeps the caret at the end while digits are typed into a role limit cell", async () => {
    const wrapper = await mountQuota();
    await flushPromises();
    await wrapper.vm.updateActiveTab("role-limits");
    await flushPromises();
    await wrapper.find('button[data-test^="o2-table-expand-"]').trigger("click");
    await flushPromises();
    await flushPromises();
    wrapper.vm.editTableWithInput();
    await nextTick();
    await flushPromises();

    const cell = wrapper.find(".editable-cell");
    await typeIntoCell(cell.element, "300");

    expect(cell.element.textContent.trim()).toBe("300");
    expect(Object.values(wrapper.vm.changedValues)[0]).toMatchObject({ list: 300 });
    wrapper.unmount();
  });

  it("leaves a focused cell alone while typing and shows the stored number once it blurs", async () => {
    const wrapper = await mountQuota();
    await flushPromises();
    wrapper.vm.editTableWithInput();
    await nextTick();
    await flushPromises();

    const el = wrapper.find(".editable-cell").element;
    await typeIntoCell(el, "007");
    expect(document.activeElement).toBe(el);
    expect(el.textContent.trim()).toBe("007");
    expect(wrapper.vm.changedValues.module_1.list).toBe(7);

    el.blur();
    await nextTick();
    expect(el.textContent.trim()).toBe("7");
    wrapper.unmount();
  });

  it("drops typed edits on cancel and shows the original value when editing again", async () => {
    const wrapper = await mountQuota();
    await flushPromises();
    wrapper.vm.editTableWithInput();
    await nextTick();
    await flushPromises();
    await typeIntoCell(wrapper.find(".editable-cell").element, "55");
    expect(wrapper.vm.changedValues.module_1.list).toBe(55);

    wrapper.vm.cancelChanges();
    await nextTick();
    expect(wrapper.find(".editable-cell").exists()).toBe(false);
    wrapper.vm.editTableWithInput();
    await nextTick();
    await flushPromises();
    expect(wrapper.find(".editable-cell").element.textContent.trim()).toBe("10");
    wrapper.unmount();
  });

  it("follows edits and resets that arrive from outside while the cell is not focused", async () => {
    const wrapper = await mountQuota();
    await flushPromises();
    wrapper.vm.editTableWithInput();
    await nextTick();
    await flushPromises();

    const cell = wrapper.find(".editable-cell");
    expect(cell.element.textContent.trim()).toBe("10");
    wrapper.vm.changedValues = { module_1: { list: 99 } };
    await nextTick();
    expect(cell.element.textContent.trim()).toBe("99");
    wrapper.vm.changedValues = {};
    await nextTick();
    expect(cell.element.textContent.trim()).toBe("10");
    wrapper.unmount();
  });
});
