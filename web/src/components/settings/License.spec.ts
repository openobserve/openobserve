import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises, enableAutoUnmount } from "@vue/test-utils";
import License from "./License.vue";
import { makeLicenseSchema } from "./License.schema";
import licenseServer from "@/services/license_server";
import { createStore } from "vuex";
import i18n from "@/locales";
import type { AxiosResponse } from "axios";
import zo_config from "@/services/config";
import { LICENSE_BOUNDARY_RETRY_MS, LICENSE_REFRESH_SETTLE_MS } from "@/utils/licenseWaivers";
import { useConfirmDialog } from "@/composables/useConfirmDialog";

// Helper to create mock Axios responses
const createAxiosResponse = <T = any>(data: T): AxiosResponse<T> => ({
  data,
  status: 200,
  statusText: "OK",
  headers: {},
  config: {} as any,
});

// Stub ODialog so tests are deterministic (no Portal/Reka teleport)
// and so we can assert on the props the component forwards + emit
// the click events the component listens to.
const ODialogStub = {
  name: "ODialog",
  inheritAttrs: false,
  props: [
    "open",
    "size",
    "title",
    "subTitle",
    "persistent",
    "showClose",
    "width",
    "primaryButtonLabel",
    "secondaryButtonLabel",
    "neutralButtonLabel",
    "primaryButtonVariant",
    "secondaryButtonVariant",
    "neutralButtonVariant",
    "primaryButtonDisabled",
    "secondaryButtonDisabled",
    "neutralButtonDisabled",
    "primaryButtonLoading",
    "secondaryButtonLoading",
    "neutralButtonLoading",
  ],
  emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
  template: `
    <div
      data-test="o-dialog-stub"
      :data-open="String(open)"
      :data-size="size"
      :data-title="title"
      :data-primary-label="primaryButtonLabel"
      :data-secondary-label="secondaryButtonLabel"
      :data-primary-disabled="String(primaryButtonDisabled)"
    >
      <span data-test="o-dialog-stub-title">{{ title }}</span>
      <slot name="header" />
      <slot />
      <slot name="footer" />
      <button
        data-test="o-dialog-stub-primary"
        :disabled="primaryButtonDisabled"
        @click="$emit('click:primary')"
      >{{ primaryButtonLabel }}</button>
      <button
        data-test="o-dialog-stub-secondary"
        @click="$emit('click:secondary')"
      >{{ secondaryButtonLabel }}</button>
    </div>
  `,
};

// Mock the license server service
vi.mock("@/services/license_server", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      get_license: vi.fn(),
      update_license: vi.fn(),
      check_license: vi.fn(),
      refresh_license_limits: vi.fn(),
    },
  });
});

vi.mock("@/services/config", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { get_config_full: vi.fn() },
  });
});

vi.mock("@/components/dashboards/panels/ChartRenderer.vue", () => ({
  __esModule: true,
  default: {
    name: "ChartRenderer",
    template: '<div data-test-stub="chart-renderer"></div>',
    props: ["data"],
  },
}));

// Mock the LicensePeriod component
vi.mock("@/enterprise/components/billings/LicensePeriod.vue", () => ({
  default: {
    name: "LicensePeriod",
    template: '<div data-test="license-period">License Period</div>',
    emits: ["renew"],
  },
}));

const mockToast = vi.fn();
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: any[]) => mockToast(...args),
}));

const mockDialog = vi.fn().mockReturnValue({
  onOk: vi.fn().mockReturnThis(),
  onCancel: vi.fn().mockReturnThis(),
});

enableAutoUnmount(afterEach);

describe("License.vue", () => {
  let store: any;
  let wrapper: any;

  const mockLicenseData = {
    installation_id: "test-installation-123",
    key: "test-license-key-12345678901234567890",
    license: {
      license_id: "license-123",
      active: true,
      created_at: 1704067200000000, // 2024-01-01 00:00:00
      expires_at: 1735689600000000, // 2025-01-01 00:00:00
      company: "Test Company",
      contact_name: "John Doe",
      contact_email: "john@example.com",
      limits: {
        Ingestion: {
          typ: "PerDayCount",
          value: 50,
        },
      },
    },
    ingestion_used: 45.5,
    ingestion_exceeded: 2,
    can_update_license: true,
  };

  const createWrapper = (options = {}) => {
    store = createStore({
      state: {
        zoConfig: {
          license_server_url: "https://license.example.com",
          license_expiry: null,
          ingestion_history: [
            { ts: "2026-05-02T00:00:00", value: 3072 },
            { ts: "2026-05-01T00:00:00", value: 2048 },
          ],
        },
      },
    });

    return mount(License, {
      global: {
        plugins: [store, i18n],
        stubs: {
          LicensePeriod: true,
          ODialog: ODialogStub,
        },
      },
      ...options,
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockToast.mockClear();
    mockDialog.mockClear();
    // Mock window.location
    delete (window as any).location;
    window.location = {
      href: "http://localhost:3000",
      origin: "http://localhost:3000",
      search: "",
    } as any;
  });

  describe("Component Mounting", () => {
    it("should mount successfully", () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(mockLicenseData));
      wrapper = createWrapper();
      expect(wrapper.exists()).toBe(true);
    });

    it("should show loading spinner while fetching license data", async () => {
      vi.mocked(licenseServer.get_license).mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve(createAxiosResponse(mockLicenseData)), 100),
          ),
      );
      wrapper = createWrapper();
      await wrapper.vm.$nextTick();

      // Check if loading text is present initially
      const hasLoadingText = wrapper.text().includes("Loading license information");
      expect(hasLoadingText).toBe(true);
    });

    it("should call loadLicenseData on mount", async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(mockLicenseData));
      wrapper = createWrapper();
      await flushPromises();

      expect(licenseServer.get_license).toHaveBeenCalledTimes(1);
    });
  });

  describe("No License State", () => {
    const noLicenseData = {
      installation_id: "test-installation-123",
      license: null,
    };

    beforeEach(async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(noLicenseData));
      wrapper = createWrapper();
      await flushPromises();
    });

    it("renders markup in a translated contact message", async () => {
      const locale = i18n.global.locale.value;
      const original = i18n.global.getLocaleMessage(locale).about.contact_admin_license;
      const setMessage = (contact_admin_license: unknown) =>
        i18n.global.mergeLocaleMessage(locale, { about: { contact_admin_license } });
      setMessage("Paste the key here, <strong>or:</strong>");
      try {
        wrapper.unmount();
        wrapper = createWrapper();
        await flushPromises();
        expect(wrapper.text()).toContain("Paste the key here, or:");
      } finally {
        setMessage(original);
      }
    });

    it('should display "No license found" message when license is null', () => {
      expect(wrapper.text()).toContain("No license found");
      expect(wrapper.text()).toContain("Without a license, ingestion is limited to");
      expect(wrapper.text()).not.toContain("The current license allows");
    });

    it("should display installation ID", () => {
      expect(wrapper.text()).toContain("Installation ID:");
      expect(wrapper.text()).toContain("test-installation-123");
    });

    it("should show license key input textarea", () => {
      const textarea = wrapper.find('textarea[placeholder="Paste your license key here..."]');
      expect(textarea.exists()).toBe(true);
    });

    it('should show "Get license" button', () => {
      const buttons = wrapper.findAll("button");
      const getLicenseBtn = buttons.find((btn: any) => btn.text().includes("Get license"));
      expect(getLicenseBtn).toBeTruthy();
    });

    it("keeps the Update license button enabled even when empty (R3 — schema-gated)", () => {
      const updateBtn = wrapper
        .findAll("button")
        .find((btn: any) => btn.text().includes("Update license"));
      expect(updateBtn?.attributes("disabled")).toBeUndefined();
    });

    it("should keep the Update license button enabled when a key is entered", async () => {
      const textarea = wrapper.find("textarea");
      await textarea.setValue("new-license-key-value");
      await wrapper.vm.$nextTick();

      const updateBtn = wrapper
        .findAll("button")
        .find((btn: any) => btn.text().includes("Update license"));
      expect(updateBtn?.attributes("disabled")).toBeUndefined();
    });

    it("blocks the submit and does NOT call update_license when the key is empty (real OForm)", async () => {
      vi.mocked(licenseServer.update_license).mockResolvedValue(
        createAxiosResponse({ success: true }),
      );
      const form = wrapper.findComponent({ name: "OForm" });
      expect(form.exists()).toBe(true);
      await (form.vm as any).form.handleSubmit();
      await flushPromises();

      expect((form.vm as any).form.state.isValid).toBe(false);
      expect(licenseServer.update_license).not.toHaveBeenCalled();
    });

    it("submits when a valid key is entered (real OForm)", async () => {
      vi.mocked(licenseServer.update_license).mockResolvedValue(
        createAxiosResponse({ success: true }),
      );
      const textarea = wrapper.find("textarea");
      await textarea.setValue("a-valid-license-key");
      await wrapper.vm.$nextTick();

      const form = wrapper.findComponent({ name: "OForm" });
      await (form.vm as any).form.handleSubmit();
      await flushPromises();

      expect(licenseServer.update_license).toHaveBeenCalledWith("a-valid-license-key");
    });
  });

  describe("Active License State", () => {
    beforeEach(async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(mockLicenseData));
      wrapper = createWrapper();
      await flushPromises();
    });

    it("should display license information when license exists", () => {
      expect(wrapper.text()).toContain("License information");
      expect(wrapper.text()).toContain("license-123");
      expect(wrapper.text()).toContain("Test Company");
    });

    it("should display installation ID", () => {
      expect(wrapper.text()).toContain("test-installation-123");
    });

    it("should display license status as badge", () => {
      expect(wrapper.text()).toContain("Active");
    });

    it("should display company name", () => {
      expect(wrapper.text()).toContain("Test Company");
    });

    it("should display contact information", () => {
      expect(wrapper.text()).toContain("John Doe");
      expect(wrapper.text()).toContain("john@example.com");
    });

    it("should display masked license key", () => {
      expect(wrapper.text()).toContain("test-");
      expect(wrapper.text()).toContain("*****");
    });

    it('should show "Request new license" button', () => {
      const buttons = wrapper.findAll("button");
      const requestBtn = buttons.find((btn: any) => btn.text().includes("Request new license"));
      expect(requestBtn).toBeTruthy();
    });

    it('should show "Add new license key" button', () => {
      const buttons = wrapper.findAll("button");
      const addBtn = buttons.find((btn: any) => btn.text().includes("Add new license key"));
      expect(addBtn).toBeTruthy();
    });

    it("should hide update form by default", () => {
      expect(wrapper.vm.showUpdateForm).toBe(false);
    });

    it('should show update form when "Add new license key" is clicked', async () => {
      wrapper.vm.showUpdateFormAndFocus();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.showUpdateForm).toBe(true);
    });
  });

  describe("Usage information", () => {
    beforeEach(async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(mockLicenseData));
      wrapper = createWrapper();
      await flushPromises();
    });

    it("should display usage information section", () => {
      expect(wrapper.text()).toContain("Usage information");
      expect(wrapper.text()).toContain("50 GB of data ingestion per day");
    });

    it("should calculate ingestion usage percentage correctly", () => {
      expect(wrapper.vm.ingestionUsagePercent).toBe(45.5);
    });

    it("should display ingestion limit", () => {
      expect(wrapper.text()).toContain("50 GB of data ingestion per day");
    });

    it("should display ingestion type", () => {
      // The ingestion type is not directly displayed in the new UI
      // It's used internally for the limit calculation
      expect(wrapper.vm.licenseData.license.limits.Ingestion.typ).toBe("PerDayCount");
    });

    it("should display limit exceeded count", () => {
      expect(wrapper.text()).toContain("The limit was exceeded on 2 days this month");
    });

    it("should show green color for usage under 60%", () => {
      expect(wrapper.vm.getIngestionUsageColor()).toBe("green");
    });

    it("should show orange color for usage between 60-90%", async () => {
      const highUsageData = {
        ...mockLicenseData,
        ingestion_used: 75,
      };
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(highUsageData));
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.vm.getIngestionUsageColor()).toBe("orange");
    });

    it("should show red color for usage above 90%", async () => {
      const criticalUsageData = {
        ...mockLicenseData,
        ingestion_used: 95,
      };
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse(criticalUsageData),
      );
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.vm.getIngestionUsageColor()).toBe("red");
    });
  });

  describe("Unlimited License", () => {
    const unlimitedLicenseData = {
      ...mockLicenseData,
      license: {
        ...mockLicenseData.license,
        limits: {
          Ingestion: {
            typ: "Unlimited",
            value: 0,
          },
        },
      },
    };

    beforeEach(async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse(unlimitedLicenseData),
      );
      wrapper = createWrapper();
      await flushPromises();
    });

    it("should identify unlimited license type", () => {
      expect(wrapper.vm.isIngestionUnlimited).toBe(true);
    });

    it("should show 0% usage for unlimited license", () => {
      expect(wrapper.vm.ingestionUsagePercent).toBe(0);
    });

    it('should display "Unlimited" in usage section', () => {
      // For unlimited license, the component displays a disclaimer instead of "Unlimited" text
      // Check that the disclaimer is displayed
      expect(wrapper.text()).toContain("Usage shows 0% for unlimited plans");
    });

    it("should show disclaimer for unlimited plans", () => {
      expect(wrapper.text()).toContain("Usage shows 0% for unlimited plans");
    });
  });

  describe("License state reload after apply", () => {
    const setConfig = vi.fn();

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      setConfig.mockClear();
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(mockLicenseData));
      vi.mocked(zo_config.get_config_full).mockResolvedValue(
        createAxiosResponse({ license_search_allowed: true }),
      );
      store = createStore({
        state: {
          zoConfig: { license_server_url: "https://license.example.com", license_expiry: null },
          selectedOrganization: { identifier: "acme" },
        },
        actions: { setConfig },
      });
      wrapper = mount(License, {
        global: { plugins: [store, i18n], stubs: { LicensePeriod: true, ODialog: ODialogStub } },
      });
      await flushPromises();
    });

    afterEach(() => vi.useRealTimers());

    it("applying a key reloads license state after the settle delay", async () => {
      vi.mocked(licenseServer.update_license).mockResolvedValue(
        createAxiosResponse({ success: true }),
      );
      wrapper.vm.licenseKey = "new-license-key";
      await wrapper.vm.updateLicense();
      await flushPromises();
      await vi.advanceTimersByTimeAsync(LICENSE_REFRESH_SETTLE_MS - 1);
      expect(setConfig).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await flushPromises();
      expect(setConfig).toHaveBeenCalledTimes(1);
    });

    it("the page data reloads when the settle delay elapses", async () => {
      vi.mocked(licenseServer.update_license).mockResolvedValue(
        createAxiosResponse({ success: true }),
      );
      wrapper.vm.licenseKey = "new-license-key";
      await wrapper.vm.updateLicense();
      await flushPromises();
      const before = vi.mocked(licenseServer.get_license).mock.calls.length;
      await vi.advanceTimersByTimeAsync(LICENSE_REFRESH_SETTLE_MS);
      await flushPromises();
      expect(vi.mocked(licenseServer.get_license).mock.calls.length).toBe(before + 1);
    });

    it("text typed into the update form survives the immediate and scheduled reloads", async () => {
      const onlineData = {
        ...mockLicenseData,
        can_update_license: true,
        refresh: {
          mode: "online",
          registration: "registered",
          server_host: "license.openobserve.ai",
          key_id: "synthetic-id",
          last_success_at: null,
          key_at_rest: "encrypted",
          last_outcome: null,
        },
      };
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(onlineData));
      vi.mocked(licenseServer.refresh_license_limits).mockResolvedValue(
        createAxiosResponse({ outcome: "unchanged" }),
      );
      wrapper.vm.licenseData = onlineData;
      wrapper.vm.showUpdateForm = true;
      await flushPromises();
      const field = () => wrapper.find('textarea[data-test="update-license-key-input-field"]');
      await field().setValue("half-typed-key");

      await wrapper.get('[data-test="license-online-refresh"]').trigger("click");
      await flushPromises();
      expect(field().element.value).toBe("half-typed-key");

      await vi.advanceTimersByTimeAsync(LICENSE_REFRESH_SETTLE_MS);
      await flushPromises();
      expect(wrapper.text()).not.toContain("Loading license information");
      expect(field().element.value).toBe("half-typed-key");
    });

    it("an older node's response without refresh status still offers a limits refresh", async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse({ ...mockLicenseData, can_update_license: true }),
      );
      vi.mocked(licenseServer.refresh_license_limits).mockResolvedValue(createAxiosResponse(""));
      wrapper.unmount();
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.find('[data-test="license-online-card"]').exists()).toBe(false);
      const before = vi.mocked(licenseServer.get_license).mock.calls.length;
      await wrapper.get('[data-test="refresh-license-limits-btn"]').trigger("click");
      await flushPromises();
      expect(licenseServer.refresh_license_limits).toHaveBeenCalledTimes(1);
      expect(vi.mocked(licenseServer.get_license).mock.calls.length).toBeGreaterThan(before);
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "Limits refreshed; online refresh needs all nodes upgraded",
        }),
      );
    });

    it("an older node's response hides the limits refresh without update permission", async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse({ ...mockLicenseData, can_update_license: false }),
      );
      wrapper.unmount();
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.find('[data-test="refresh-license-limits-btn"]').exists()).toBe(false);
    });

    it("refresh button lives in the online card", async () => {
      wrapper.vm.licenseData = {
        ...mockLicenseData,
        refresh: {
          mode: "online",
          registration: "registered",
          server_host: "license.openobserve.ai",
          key_id: "synthetic-id",
          last_success_at: null,
          key_at_rest: "encrypted",
          last_outcome: null,
        },
        can_update_license: true,
      };
      await flushPromises();
      expect(wrapper.find('[data-test="refresh-license-limits-btn"]').exists()).toBe(false);
      expect(
        wrapper
          .find('[data-test="license-online-card"] [data-test="license-online-refresh"]')
          .text(),
      ).toBe("Refresh now");
    });

    it("unmounting before the delay cancels the reload", async () => {
      vi.mocked(licenseServer.update_license).mockResolvedValue(
        createAxiosResponse({ success: true }),
      );
      wrapper.vm.licenseKey = "new-license-key";
      await wrapper.vm.updateLicense();
      await flushPromises();
      wrapper.unmount();
      await vi.advanceTimersByTimeAsync(LICENSE_REFRESH_SETTLE_MS * 2);
      expect(setConfig).not.toHaveBeenCalled();
    });

    it("passes the high-water warning and permission to the status card", async () => {
      const warning = {
        source: "db",
        license_id: "lic_1",
        loaded_rev: Date.UTC(2026, 9, 14) * 1000,
        hwm_rev: Date.UTC(2026, 9, 20) * 1000,
      };
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse({
          ...mockLicenseData,
          decision: {
            search_allowed: true,
            blocks: [],
            exceeded_days: 0,
            allowed_days: 3,
            limit_today_gb: 200,
            used_today_gb: 122,
            waiver_ids_applied: [],
          },
          rev_hwm_warning: warning,
          can_update_license: true,
        }),
      );
      wrapper.unmount();
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.find('[data-test="license-status-rev-hwm"]').text()).toContain("stored key");
      await wrapper.find('[data-test="license-status-rev-hwm-add-key"]').trigger("click");
      expect(wrapper.vm.showUpdateForm).toBe(true);
    });
    it("a rev_rollback 409 shows both issue dates inline", async () => {
      vi.mocked(licenseServer.update_license).mockRejectedValue({
        response: {
          status: 409,
          data: {
            code: 409,
            reason: "rev_rollback",
            message: "older",
            license_id: "lic_1",
            loaded_rev: Date.UTC(2026, 9, 20) * 1000,
            pasted_rev: Date.UTC(2026, 9, 14) * 1000,
          },
        },
      });
      wrapper.vm.licenseKey = "new-license-key";
      await wrapper.vm.updateLicense();
      await flushPromises();
      expect(wrapper.find('[data-test="license-key-check-banner"]').text()).toContain(
        "Oct 20, 2026",
      );
      expect(wrapper.find('[data-test="license-key-check-banner"]').text()).toContain(
        "Oct 14, 2026",
      );
      expect(mockToast).not.toHaveBeenCalled();
    });
    it("Check key calls check_license and never update_license", async () => {
      vi.mocked(licenseServer.check_license).mockResolvedValue(
        createAxiosResponse({
          dry_run: true,
          outcome: "accept",
          license_id: "lic_1",
          message: "",
          same_license: true,
          loaded_rev: 1,
          pasted_rev: 2,
          waivers_added: [],
          waivers_removed: [],
        }),
      );
      wrapper.vm.showUpdateForm = true;
      await flushPromises();
      await wrapper
        .find('textarea[data-test="update-license-key-input-field"]')
        .setValue("checked-key");
      await wrapper.find('[data-test="check-update-license-btn"]').trigger("click");
      await flushPromises();
      expect(licenseServer.check_license).toHaveBeenCalledWith("checked-key");
      expect(licenseServer.update_license).not.toHaveBeenCalled();
      expect(wrapper.text()).toContain("same waivers");
    });
    it("draft edits discard a pending preview and block accidental updates", async () => {
      let resolve: (response: AxiosResponse) => void = () => {};
      vi.mocked(licenseServer.check_license).mockImplementation(
        () => new Promise((r) => (resolve = r)),
      );
      wrapper.vm.showUpdateForm = true;
      await flushPromises();
      const field = wrapper.find('textarea[data-test="update-license-key-input-field"]');
      await field.setValue("first-key");
      await wrapper.find('[data-test="check-update-license-btn"]').trigger("click");
      await field.setValue("second-key");
      await wrapper.vm.updateLicense({ licenseKey: "second-key" });
      expect(licenseServer.update_license).not.toHaveBeenCalled();
      resolve(
        createAxiosResponse({
          dry_run: true,
          outcome: "accept",
          license_id: "lic_1",
          message: "",
          same_license: true,
          loaded_rev: 1,
          pasted_rev: 2,
          waivers_added: [],
          waivers_removed: [],
        }),
      );
      await flushPromises();
      expect(wrapper.find('[data-test="license-key-check-banner"]').exists()).toBe(false);
    });
    it("cancel clears the form-owned draft even when the incoming key was empty", async () => {
      wrapper.vm.showUpdateForm = true;
      await flushPromises();
      const field = () => wrapper.find('textarea[data-test="update-license-key-input-field"]');
      await field().setValue("typed-key");
      await wrapper.find('[data-test="cancel-update-license-btn"]').trigger("click");
      wrapper.vm.showUpdateForm = true;
      await flushPromises();
      expect(field().element.value).toBe("");
    });
    it("editing a completed preview clears it", async () => {
      vi.mocked(licenseServer.check_license).mockResolvedValue(
        createAxiosResponse({
          dry_run: true,
          outcome: "accept",
          license_id: "lic_1",
          message: "",
          same_license: true,
          loaded_rev: 1,
          pasted_rev: 2,
          waivers_added: [],
          waivers_removed: [],
        }),
      );
      wrapper.vm.showUpdateForm = true;
      await flushPromises();
      const field = wrapper.find('textarea[data-test="update-license-key-input-field"]');
      await field.setValue("first-key");
      await wrapper.find('[data-test="check-update-license-btn"]').trigger("click");
      await flushPromises();
      expect(wrapper.find('[data-test="license-key-check-banner"]').exists()).toBe(true);
      await field.setValue("second-key");
      expect(wrapper.find('[data-test="license-key-check-banner"]').exists()).toBe(false);
    });
    it("an accept preview lists added and removed waivers", async () => {
      const waiver = {
        id: "added",
        type: "search_unblock",
        starts_at: 1,
        ends_at: Date.UTC(2026, 9, 30) * 1000,
        note: "Added waiver",
      };
      vi.mocked(licenseServer.check_license).mockResolvedValue(
        createAxiosResponse({
          dry_run: true,
          outcome: "accept",
          license_id: "lic_1",
          message: "",
          same_license: true,
          loaded_rev: 1,
          pasted_rev: 2,
          waivers_added: [waiver],
          waivers_removed: [{ ...waiver, id: "removed", note: "Removed waiver" }],
        }),
      );
      wrapper.vm.showUpdateForm = true;
      await flushPromises();
      await wrapper
        .find('textarea[data-test="update-license-key-input-field"]')
        .setValue("checked-key");
      await wrapper.find('[data-test="check-update-license-btn"]').trigger("click");
      await flushPromises();
      const text = wrapper.find('[data-test="license-key-check"]').text();
      expect(text).toContain("Added (1)");
      expect(text).toContain("Removed (1)");
      expect(text).toContain("Added waiver");
      expect(text).toContain("Removed waiver");
    });
    it("a 409 without a rev reason still toasts the server message", async () => {
      vi.mocked(licenseServer.update_license).mockRejectedValue({
        response: {
          status: 409,
          data: { code: 409, reason: "future_reason", message: "Generic conflict" },
        },
      });
      await wrapper.vm.updateLicense({ licenseKey: "checked-key" });
      await flushPromises();
      expect(mockToast.mock.calls.at(-1)?.[0].message).toContain("Generic conflict");
    });
    for (const status of [400, 403]) {
      it(`a failed check (${status}) appears inline`, async () => {
        vi.mocked(licenseServer.check_license).mockRejectedValue({
          response: { status, data: { message: "the license key could not be decoded." } },
        });
        wrapper.vm.showUpdateForm = true;
        await flushPromises();
        await wrapper
          .find('textarea[data-test="update-license-key-input-field"]')
          .setValue("checked-key");
        await wrapper.find('[data-test="check-update-license-btn"]').trigger("click");
        await flushPromises();
        expect(wrapper.find('[data-test="license-key-check-error"]').text()).toContain(
          status === 403 ? "permission" : "could not be decoded",
        );
        expect(licenseServer.update_license).not.toHaveBeenCalled();
      });
    }
    it("a malformed preview is shown as a failed check", async () => {
      vi.mocked(licenseServer.check_license).mockResolvedValue(
        createAxiosResponse({ outcome: "accept" }),
      );
      wrapper.vm.showUpdateForm = true;
      await flushPromises();
      await wrapper
        .find('textarea[data-test="update-license-key-input-field"]')
        .setValue("checked-key");
      await wrapper.find('[data-test="check-update-license-btn"]').trigger("click");
      await flushPromises();
      expect(wrapper.find('[data-test="license-key-check-error"]').text()).toContain(
        "Couldn’t check this key",
      );
    });
    it("a 409 from the env key shows the server message", async () => {
      vi.mocked(licenseServer.update_license).mockRejectedValue({
        response: { status: 409, data: { message: "Remove O2_LICENSE_KEY first" } },
      });
      wrapper.vm.licenseKey = "new-license-key";
      await wrapper.vm.updateLicense();
      await flushPromises();
      expect(mockToast.mock.calls.at(-1)?.[0].message).toContain("O2_LICENSE_KEY");
      await vi.advanceTimersByTimeAsync(LICENSE_REFRESH_SETTLE_MS * 2);
      await flushPromises();
      expect(setConfig).not.toHaveBeenCalled();
    });
  });

  describe("Update license Functionality", () => {
    afterEach(() => vi.useRealTimers());

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(mockLicenseData));
      wrapper = createWrapper();
      await flushPromises();
    });

    it("should call update_license API when updating license", async () => {
      vi.mocked(licenseServer.update_license).mockResolvedValue(
        createAxiosResponse({ success: true }),
      );

      // Set license key directly
      wrapper.vm.licenseKey = "new-license-key";

      // Call update
      await wrapper.vm.updateLicense();
      await flushPromises();

      expect(licenseServer.update_license).toHaveBeenCalledWith("new-license-key");
    });

    it("should show success notification on successful update", async () => {
      vi.mocked(licenseServer.update_license).mockResolvedValue(
        createAxiosResponse({ success: true }),
      );

      wrapper.vm.licenseKey = "new-license-key";
      await wrapper.vm.updateLicense();
      await flushPromises();

      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "success",
          message: "License updated successfully",
        }),
      );
    });

    it("should show error notification on failed update", async () => {
      vi.mocked(licenseServer.update_license).mockRejectedValue(new Error("Update failed"));

      wrapper.vm.licenseKey = "invalid-license-key";
      await wrapper.vm.updateLicense();
      await flushPromises();

      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: expect.stringContaining("Failed to update license"),
        }),
      );
    });

    it("should clear license key after successful update", async () => {
      vi.mocked(licenseServer.update_license).mockResolvedValue(
        createAxiosResponse({ success: true }),
      );

      wrapper.vm.licenseKey = "new-license-key";
      await wrapper.vm.updateLicense();
      await flushPromises();

      expect(wrapper.vm.licenseKey).toBe("");
    });

    it("should hide update form after successful update", async () => {
      vi.mocked(licenseServer.update_license).mockResolvedValue(
        createAxiosResponse({ success: true }),
      );

      wrapper.vm.showUpdateForm = true;
      wrapper.vm.licenseKey = "new-license-key";
      await wrapper.vm.updateLicense();
      await flushPromises();

      expect(wrapper.vm.showUpdateForm).toBe(false);
    });

    it("should reload license data after successful update", async () => {
      vi.mocked(licenseServer.update_license).mockResolvedValue(
        createAxiosResponse({ success: true }),
      );
      vi.mocked(licenseServer.get_license).mockClear();

      wrapper.vm.licenseKey = "new-license-key";
      await wrapper.vm.updateLicense();
      await flushPromises();

      expect(licenseServer.get_license).toHaveBeenCalled();
    });
  });

  describe("License Key Masking", () => {
    beforeEach(async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(mockLicenseData));
      wrapper = createWrapper();
      await flushPromises();
    });

    it("should mask license key correctly", () => {
      const maskedKey = wrapper.vm.maskKey("test-license-key-12345678901234567890");
      expect(maskedKey).toContain("test-");
      expect(maskedKey).toContain("*****");
      expect(maskedKey).toContain("67890");
    });

    it("should return original key if too short", () => {
      const shortKey = "short";
      const maskedKey = wrapper.vm.maskKey(shortKey);
      expect(maskedKey).toBe(shortKey);
    });

    it("should show visibility button for license key", () => {
      const oIcons = wrapper.findAllComponents({ name: "OIcon" });
      const visibilityIcon = oIcons.find((icon: any) => icon.props("name") === "visibility");
      expect(visibilityIcon).toBeTruthy();
    });

    it("should open modal when visibility button is clicked", async () => {
      wrapper.vm.showLicenseKeyModal = true;
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.showLicenseKeyModal).toBe(true);
    });
  });

  describe("License Key Modal", () => {
    beforeEach(async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(mockLicenseData));
      wrapper = createWrapper();
      await flushPromises();
    });

    it("should render ODialog stub for license key modal", () => {
      expect(wrapper.find('[data-test="o-dialog-stub"]').exists()).toBe(true);
    });

    it("should pass title prop to ODialog", () => {
      const dialog = wrapper.findComponent(ODialogStub);
      expect(dialog.props("title")).toBe("License key");
    });

    it('should pass size="md" prop to ODialog', () => {
      const dialog = wrapper.findComponent(ODialogStub);
      expect(dialog.props("size")).toBe("md");
    });

    it("should pass persistent prop to ODialog", () => {
      const dialog = wrapper.findComponent(ODialogStub);
      // Vue passes valueless boolean attributes through as an empty string for
      // string-typed props; either value satisfies the persistent contract.
      expect(["", true]).toContain(dialog.props("persistent"));
    });

    it('should pass primaryButtonLabel "Copy key" to ODialog', () => {
      const dialog = wrapper.findComponent(ODialogStub);
      expect(dialog.props("primaryButtonLabel")).toBe("Copy key");
    });

    it('should pass secondaryButtonLabel "Cancel" to ODialog', () => {
      const dialog = wrapper.findComponent(ODialogStub);
      expect(dialog.props("secondaryButtonLabel")).toBe("Cancel");
    });

    it("should bind open prop from showLicenseKeyModal state", async () => {
      const dialog = wrapper.findComponent(ODialogStub);
      expect(dialog.props("open")).toBe(false);

      wrapper.vm.showLicenseKeyModal = true;
      await wrapper.vm.$nextTick();
      expect(dialog.props("open")).toBe(true);
    });

    it("should disable primary button when license key is empty", async () => {
      // Set license data with no key
      wrapper.vm.licenseData = { ...wrapper.vm.licenseData, key: "" };
      await wrapper.vm.$nextTick();

      const dialog = wrapper.findComponent(ODialogStub);
      expect(dialog.props("primaryButtonDisabled")).toBe(true);
    });

    it("should enable primary button when license key exists", () => {
      const dialog = wrapper.findComponent(ODialogStub);
      expect(dialog.props("primaryButtonDisabled")).toBe(false);
    });

    it("should show full license key in modal", async () => {
      wrapper.vm.showLicenseKeyModal = true;
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.showLicenseKeyModal).toBe(true);
    });

    it("should copy license key to clipboard when click:primary is emitted", async () => {
      const clipboardWriteText = vi.fn().mockResolvedValue(undefined);
      Object.assign(navigator, {
        clipboard: {
          writeText: clipboardWriteText,
        },
      });

      const dialog = wrapper.findComponent(ODialogStub);
      await dialog.vm.$emit("click:primary");
      await flushPromises();

      expect(clipboardWriteText).toHaveBeenCalledWith(mockLicenseData.key);
    });

    it("should copy license key to clipboard via method", async () => {
      const clipboardWriteText = vi.fn().mockResolvedValue(undefined);
      Object.assign(navigator, {
        clipboard: {
          writeText: clipboardWriteText,
        },
      });

      await wrapper.vm.copyLicenseKey();

      expect(clipboardWriteText).toHaveBeenCalledWith(mockLicenseData.key);
    });

    it("should show success notification after copying", async () => {
      Object.assign(navigator, {
        clipboard: {
          writeText: vi.fn().mockResolvedValue(undefined),
        },
      });

      await wrapper.vm.copyLicenseKey();

      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "success",
          message: expect.stringContaining("copied"),
        }),
      );
    });

    it("should close modal after copying", async () => {
      Object.assign(navigator, {
        clipboard: {
          writeText: vi.fn().mockResolvedValue(undefined),
        },
      });

      wrapper.vm.showLicenseKeyModal = true;
      await wrapper.vm.copyLicenseKey();

      expect(wrapper.vm.showLicenseKeyModal).toBe(false);
    });

    it("should close modal when click:secondary is emitted", async () => {
      wrapper.vm.showLicenseKeyModal = true;
      await wrapper.vm.$nextTick();

      const dialog = wrapper.findComponent(ODialogStub);
      await dialog.vm.$emit("click:secondary");
      await flushPromises();

      expect(wrapper.vm.showLicenseKeyModal).toBe(false);
    });
  });

  describe("Get license Redirect", () => {
    beforeEach(async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(mockLicenseData));
      wrapper = createWrapper();
      await flushPromises();
    });

    it("should open license request URL in new tab", () => {
      const windowOpenSpy = vi.spyOn(window, "open").mockImplementation(() => null);

      wrapper.vm.redirectToGetLicense();

      expect(windowOpenSpy).toHaveBeenCalledWith(
        expect.stringContaining("license.example.com"),
        "_blank",
      );
    });

    it("should include installation ID in license request URL", () => {
      const windowOpenSpy = vi.spyOn(window, "open").mockImplementation(() => null);

      wrapper.vm.redirectToGetLicense();

      expect(windowOpenSpy).toHaveBeenCalledWith(
        expect.stringContaining("test-installation-123"),
        "_blank",
      );
    });

    it("should include base URL in license request", () => {
      const windowOpenSpy = vi.spyOn(window, "open").mockImplementation(() => null);

      wrapper.vm.redirectToGetLicense();

      expect(windowOpenSpy).toHaveBeenCalledWith(expect.stringContaining("base_url="), "_blank");
    });
  });

  describe("URL Auto-fill License Key", () => {
    beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
    afterEach(() => vi.useRealTimers());

    it("should auto-fill license key from URL parameters", async () => {
      window.location.search = "?installation_id=test-installation-123&license_key=auto-filled-key";

      const noLicenseData = {
        installation_id: "test-installation-123",
        license: null,
      };

      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(noLicenseData));
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.vm.licenseKey).toBe("auto-filled-key");
      expect(wrapper.vm.isLicenseKeyAutoFilled).toBe(true);
    });

    it("should show auto-fill banner when license key is from URL", async () => {
      window.location.search = "?installation_id=test-installation-123&license_key=auto-filled-key";

      const noLicenseData = {
        installation_id: "test-installation-123",
        license: null,
      };

      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(noLicenseData));
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.text()).toContain("License key auto-filled from URL");
    });

    it("should clear URL parameters after successful update", async () => {
      window.location.search = "?installation_id=test-installation-123&license_key=auto-filled-key";
      const replaceStateSpy = vi.spyOn(window.history, "replaceState");

      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(mockLicenseData));
      vi.mocked(licenseServer.update_license).mockResolvedValue(
        createAxiosResponse({ success: true }),
      );

      wrapper = createWrapper();
      await flushPromises();

      wrapper.vm.licenseKey = "new-key";
      await wrapper.vm.updateLicense();
      await flushPromises();

      expect(replaceStateSpy).toHaveBeenCalled();
    });

    it("should not auto-fill if installation IDs do not match", async () => {
      window.location.search = "?installation_id=different-id&license_key=auto-filled-key";

      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(mockLicenseData));
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.vm.licenseKey).toBe("");
      expect(wrapper.vm.isLicenseKeyAutoFilled).toBe(false);
    });
  });

  describe("Date Formatting", () => {
    beforeEach(async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(mockLicenseData));
      wrapper = createWrapper();
      await flushPromises();
    });

    it("should format timestamp to readable date", () => {
      const timestamp = 1704067200000000; // 2024-01-01 00:00:00
      const formatted = wrapper.vm.formatDate(timestamp);
      expect(formatted).toBeTruthy();
      expect(typeof formatted).toBe("string");
    });

    it("should display formatted created date", () => {
      expect(wrapper.text()).toContain("Created at");
    });

    it("should display formatted expiry date", () => {
      expect(wrapper.text()).toContain("Expires at");
    });
  });

  describe("Error Handling", () => {
    it("should show error notification when loading license fails", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      vi.mocked(licenseServer.get_license).mockRejectedValue(new Error("Network error"));

      wrapper = createWrapper();
      await flushPromises();

      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: expect.stringContaining("Failed to load"),
        }),
      );

      consoleErrorSpy.mockRestore();
    });

    it("should handle clipboard copy failure gracefully", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(mockLicenseData));
      wrapper = createWrapper();
      await flushPromises();

      Object.assign(navigator, {
        clipboard: {
          writeText: vi.fn().mockRejectedValue(new Error("Clipboard error")),
        },
      });

      await wrapper.vm.copyLicenseKey();

      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: expect.stringContaining("Failed to copy"),
        }),
      );

      consoleErrorSpy.mockRestore();
    });
  });

  describe("limitBreachAllowedCount", () => {
    it("should return limit_breach_allowed_count from license when version >= 2", async () => {
      const v2LicenseData = {
        ...mockLicenseData,
        license: {
          ...mockLicenseData.license,
          version: 2,
          limit_breach_allowed_count: 2,
        },
      };
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(v2LicenseData));
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.vm.limitBreachAllowedCount).toBe(2);
    });

    it("should return limit_breach_allowed_count when version is 3 (>= 2)", async () => {
      const v3LicenseData = {
        ...mockLicenseData,
        license: {
          ...mockLicenseData.license,
          version: 3,
          limit_breach_allowed_count: 5,
        },
      };
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(v3LicenseData));
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.vm.limitBreachAllowedCount).toBe(5);
    });

    it("should return 3 when license has no version (v1 implied)", async () => {
      const v1LicenseData = {
        ...mockLicenseData,
        license: {
          ...mockLicenseData.license,
          // no version field
        },
      };
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(v1LicenseData));
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.vm.limitBreachAllowedCount).toBe(3);
    });

    it("should return 3 when license version is 1", async () => {
      const v1LicenseData = {
        ...mockLicenseData,
        license: {
          ...mockLicenseData.license,
          version: 1,
          limit_breach_allowed_count: 10,
        },
      };
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(v1LicenseData));
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.vm.limitBreachAllowedCount).toBe(3);
    });

    it("should return 3 when license is null", async () => {
      const noLicenseData = {
        installation_id: "test-installation-123",
        license: null,
      };
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(noLicenseData));
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.vm.limitBreachAllowedCount).toBe(3);
    });

    it("should fall back to 3 when version >= 2 but limit_breach_allowed_count is missing", async () => {
      const v2NoCountData = {
        ...mockLicenseData,
        license: {
          ...mockLicenseData.license,
          version: 2,
          // limit_breach_allowed_count not set
        },
      };
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(v2NoCountData));
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.vm.limitBreachAllowedCount).toBe(3);
    });

    it("should use limitBreachAllowedCount in remaining days calculation", async () => {
      const v2LicenseData = {
        ...mockLicenseData,
        license: {
          ...mockLicenseData.license,
          version: 2,
          limit_breach_allowed_count: 2,
        },
        ingestion_exceeded: 1,
      };
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(v2LicenseData));
      wrapper = createWrapper();
      await flushPromises();

      // With limit_breach_allowed_count=2 and ingestion_exceeded=1, remaining=1
      expect(wrapper.vm.limitBreachAllowedCount - wrapper.vm.licenseData.ingestion_exceeded).toBe(
        1,
      );
    });
  });

  describe("Backend search decision", () => {
    it("passes GET waiver data to the status card", async () => {
      const date = new Date();
      const now = date.getTime() * 1000;
      const monthStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) * 1000;
      const monthEnd = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) * 1000;
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse({
          ...withDecision({ allowed_days: 5, exceeded_days: 4 }),
          base: { ...decision, allowed_days: 3, exceeded_days: 4 },
          waivers: [
            {
              id: "breach",
              type: "breach_days",
              extra: 2,
              starts_at: monthStart,
              ends_at: monthEnd,
              note: "",
            },
            {
              id: "grace",
              type: "report_grace",
              starts_at: now - 1000000,
              ends_at: now + 1000000,
              note: "",
            },
          ],
        }),
      );
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.find("[data-test=license-status-days]").text()).toContain(
        "3 allowed this month + 2 from a waiver · 4 used",
      );
      expect(wrapper.find("[data-test=license-status-reporting]").text()).toContain(
        "features stay on while reports catch up",
      );
    });
    const decision = {
      search_allowed: true,
      blocks: [],
      exceeded_days: 0,
      allowed_days: 3,
      limit_today_gb: 50,
      used_today_gb: 10,
      waiver_ids_applied: [],
    };
    const withDecision = (over: Record<string, unknown>) => ({
      ...mockLicenseData,
      license: { ...mockLicenseData.license, version: 2, limit_breach_allowed_count: 3 },
      ingestion_exceeded: 4,
      decision: { ...decision, ...over },
    });

    it("does not claim features are restricted when the backend allows search", async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse(withDecision({ search_allowed: true })),
      );
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.html()).not.toContain("some application features may be temporarily");
    });

    it("a pause for a report failure under the day limit claims no over-limit days", async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse({
          ...withDecision({ search_allowed: false, blocks: ["report_failure"], exceeded_days: 2 }),
          ingestion_exceeded: 2,
        }),
      );
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.html()).toContain("allowance left of 3 max");
      expect(wrapper.html()).not.toContain("some application features may be temporarily");
    });

    it("days over the limit with search still on claim no restriction", async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse(
          withDecision({ search_allowed: true, blocks: ["usage_over_limit"], exceeded_days: 4 }),
        ),
      );
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.html()).not.toContain("some application features may be temporarily");
    });

    it("an unevaluated pause states the limit from the counters", async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse({
          ...withDecision({ search_allowed: false, blocks: [], exceeded_days: 4 }),
          evaluated_at: 0,
        }),
      );
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.html()).toContain("some application features may be temporarily");
    });

    it("a pause for days over the limit states the limit", async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse(
          withDecision({ search_allowed: false, blocks: ["usage_over_limit"], exceeded_days: 4 }),
        ),
      );
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.html()).toContain("some application features may be temporarily");
    });

    it("renders the status card when the backend sends a decision", async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(withDecision({})));
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.find("[data-test=license-status-card]").exists()).toBe(true);
    });

    it("uses the licence grace count until the backend has evaluated", async () => {
      const synthesised = withDecision({ allowed_days: 3 });
      synthesised.license.limit_breach_allowed_count = 5;
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse({ ...synthesised, evaluated_at: 0 }),
      );
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.vm.limitBreachAllowedCount).toBe(5);

      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse({ ...synthesised, evaluated_at: 1792000000000000 }),
      );
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.vm.limitBreachAllowedCount).toBe(3);
    });

    it("keeps Add new license key enabled while the env key is in use", async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse({ ...withDecision({}), env_key_active: true, env_key_in_use: true }),
      );
      wrapper = createWrapper();
      await flushPromises();

      const btn = wrapper.find("[data-test=add-license-key-btn]");
      expect(btn.attributes("aria-disabled")).toBeUndefined();
      expect(btn.attributes("disabled")).toBeUndefined();
      await btn.trigger("click");
      expect(wrapper.vm.showUpdateForm).toBe(true);
    });

    it("keeps Add new license key enabled without the env key", async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse({ ...withDecision({}), env_key_active: false }),
      );
      wrapper = createWrapper();
      await flushPromises();

      const btn = wrapper.find("[data-test=add-license-key-btn]");
      expect(btn.attributes("aria-disabled")).toBeUndefined();
      await btn.trigger("click");
      expect(wrapper.vm.showUpdateForm).toBe(true);
    });

    it("renders the waivers card only when waivers arrive", async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse({
          ...withDecision({}),
          waivers: [
            {
              id: "wv_1",
              type: "search_unblock",
              starts_at: 1,
              ends_at: 4102444800000000,
              note: "n",
            },
          ],
        }),
      );
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.find("[data-test=license-waivers-card]").exists()).toBe(true);
    });
  });

  describe("License features row", () => {
    const configFeatures = {
      alerts: "enabled",
      dashboards: "enabled",
      sso: "enabled",
      rbac: "locked",
      ai: "locked",
      pipelines: "hidden",
    };
    const featureDefinition = {
      features: {
        alerts: {},
        dashboards: { gate: false },
        sso: { gate: true },
        rbac: { gate: true },
        ai: { gate: true },
        pipelines: { gate: false },
        metering: { gate: true, plumbing: true },
      },
    };

    const mountWith = async (
      license: Record<string, unknown>,
      features: object = configFeatures,
      response: object = {},
    ) => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse({
          ...mockLicenseData,
          ...response,
          license: { ...mockLicenseData.license, ...license },
        }),
      );
      store = createStore({
        state: {
          zoConfig: {
            license_server_url: "https://license.example.com",
            version: "v0.70.0",
            feature_revision: 1,
            features,
          },
        },
      });
      wrapper = mount(License, {
        global: { plugins: [store, i18n], stubs: { LicensePeriod: true, ODialog: ODialogStub } },
      });
      await flushPromises();
    };

    const find = (name: string) => wrapper.find(`[data-test=settings-license-features${name}]`);
    const items = (name: string) =>
      find(`-${name}`)
        .findAll("li")
        .map((li: any) => li.text());
    const selectTab = async (id: string) => {
      wrapper.findComponent({ name: "OToggleGroup" }).vm.$emit("update:modelValue", id);
      await flushPromises();
    };
    const licenseUrl =
      "https://license.example.com/user/request-license?base_url=http%3A%2F%2Flocalhost%3A3000&license_id=test-installation-123&o2_version=v0.70.0&feature_revision=1&features=sso";

    it("summarises unlocked of paid features and the free count", async () => {
      await mountWith({ features: ["sso"], feature_definition: featureDefinition });

      expect(find("").text()).toContain("Features");
      expect(find("-summary").text()).toBe(
        "Your license unlocks 1 of 3 paid features. 3 free features are always included.",
      );
    });

    it("splits a feature definition into unlocked, missing and free", async () => {
      await mountWith({ features: ["sso"], feature_definition: featureDefinition });

      expect(items("unlocked")).toEqual(["sso"]);
      expect(items("missing")).toEqual(["ai", "rbac"]);
      expect(items("free")).toEqual(["alerts", "dashboards", "metering"]);
    });

    it("falls back to the license list and the org config without a feature definition", async () => {
      await mountWith({ features: ["sso", "alerts"] });

      expect(items("unlocked")).toEqual(["alerts", "sso"]);
      expect(items("missing")).toEqual(["ai", "rbac"]);
      expect(items("free")).toEqual(["dashboards"]);
    });

    it("keeps a listed key unlocked even when the config hides it", async () => {
      await mountWith({ features: ["sso", "pipelines"], feature_definition: featureDefinition });

      expect(items("unlocked")).toEqual(["pipelines", "sso"]);
      expect(find("-summary").text()).toContain("2 of 4 paid features");
    });

    it("hides the missing group and request access when nothing is missing", async () => {
      await mountWith({ features: ["sso"] }, { alerts: "enabled", sso: "enabled" });

      expect(find("-missing").exists()).toBe(false);
      expect(find("-request-access").exists()).toBe(false);
    });

    it("reads 0 of N for an empty features list", async () => {
      await mountWith({ features: [], feature_definition: featureDefinition });

      expect(find("-summary").text()).toContain("0 of 2 paid features");
      expect(items("free-not-included")).toEqual(["sso"]);
      expect(find("-unlocked").exists()).toBe(false);
    });

    it("passes evaluated_at 0 down, so a stale enabled key stays missing", async () => {
      await mountWith({ features: [], feature_definition: featureDefinition }, configFeatures, {
        evaluated_at: 0,
      });

      expect(find("-free-not-included").exists()).toBe(false);
      expect(items("missing")).toContain("sso");
    });

    it("shows only the all-features summary for a license without a features list", async () => {
      await mountWith({ feature_definition: featureDefinition });

      expect(find("-summary").text()).toBe("Your license unlocks all features.");
      expect(find("-list").exists()).toBe(false);
      expect(find("-search").exists()).toBe(false);
    });

    it("always shows search, tabs and the fixed list box without expand or collapse", async () => {
      await mountWith({ features: ["sso"], feature_definition: featureDefinition });

      expect(find("-search").exists()).toBe(true);
      expect(find("-filter").exists()).toBe(true);
      expect(find("-list").classes()).toEqual(expect.arrayContaining(["h-44", "overflow-auto"]));
      expect(find("-expand").exists()).toBe(false);
      expect(find("-collapse").exists()).toBe(false);
    });

    it("shows only the selected group for a filter tab", async () => {
      await mountWith({ features: ["sso"], feature_definition: featureDefinition });

      expect(find("-filter").text()).toContain("All 6");
      expect(find("-filter").text()).toContain("Not in your license 2");
      await selectTab("missing");
      expect(items("missing")).toEqual(["ai", "rbac"]);
      expect(find("-unlocked").exists()).toBe(false);
      expect(find("-free").exists()).toBe(false);
    });

    it("searches across groups and shows the no-match state when nothing matches", async () => {
      await mountWith({ features: ["sso"], feature_definition: featureDefinition });
      const search = wrapper.findComponent({ name: "OSearchInput" });

      search.vm.$emit("update:modelValue", "AL");
      await flushPromises();
      expect(items("free")).toEqual(["alerts"]);
      expect(find("-unlocked").exists()).toBe(false);
      expect(find("-missing").exists()).toBe(false);

      search.vm.$emit("update:modelValue", "zzz");
      await flushPromises();
      expect(find("-empty").text()).toBe("No features match your search");
      search.vm.$emit("update:modelValue", "");
      await flushPromises();
      expect(find("-empty").exists()).toBe(false);
      expect(items("free")).toEqual(["alerts", "dashboards", "metering"]);
    });

    it("request access opens the same license-server page as Request new license", async () => {
      await mountWith({ features: ["sso"], feature_definition: featureDefinition });
      const open = vi.spyOn(window, "open").mockReturnValue(null);

      await find("-request-access").trigger("click");
      await wrapper.find("[data-test=request-new-license-btn]").trigger("click");

      expect(open).toHaveBeenCalledTimes(2);
      for (const call of open.mock.calls) expect(call).toEqual([licenseUrl, "_blank"]);
      open.mockRestore();
    });

    it("sends no event as a parameter from any request link", async () => {
      await mountWith({ features: ["sso"], feature_definition: featureDefinition });
      const open = vi.spyOn(window, "open").mockReturnValue(null);

      await find("-request-access").trigger("click");
      await wrapper.find("[data-test=request-new-license-btn]").trigger("click");
      wrapper.findComponent({ name: "LicensePeriod" }).vm.$emit("renew");

      expect(open).toHaveBeenCalledTimes(3);
      for (const [url] of open.mock.calls) {
        expect([...new URL(String(url)).searchParams.keys()]).toEqual([
          "base_url",
          "license_id",
          "o2_version",
          "feature_revision",
          "features",
        ]);
      }
      open.mockRestore();
    });

    it("hides the action row from a viewer who cannot update the license", async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse({ ...mockLicenseData, can_update_license: false }),
      );
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.find("[data-test=request-new-license-btn]").exists()).toBe(false);
      expect(wrapper.find("[data-test=add-license-key-btn]").exists()).toBe(false);
      expect(wrapper.find("[data-test=refresh-license-limits-btn]").exists()).toBe(false);
    });

    it("lets the masked license key wrap while the reveal button keeps its size", async () => {
      await mountWith({ features: ["sso"], feature_definition: featureDefinition });
      const button = wrapper.find("[data-test=show-license-key-btn]");

      expect(button.classes()).toContain("shrink-0");
      expect(button.element.parentElement?.classList).toContain("flex-wrap");
      expect(button.element.previousElementSibling?.classList).toContain("break-all");
    });

    it("strips trailing slashes from the license server url", async () => {
      await mountWith({ features: ["sso"], feature_definition: featureDefinition });
      store.state.zoConfig.license_server_url = "https://license.example.com//";
      const open = vi.spyOn(window, "open").mockReturnValue(null);

      await find("-request-access").trigger("click");

      expect(open).toHaveBeenCalledWith(licenseUrl, "_blank");
      open.mockRestore();
    });

    describe("new after your license", () => {
      const withNew = {
        ...configFeatures,
        vector_search: "locked",
        traces_v2: "enabled",
        legacy_beta: "hidden",
      };
      const licensed = { features: ["sso"], feature_definition: featureDefinition };

      it("lists config keys missing from the license definition, ignoring hidden ones", async () => {
        await mountWith(licensed, withNew);

        expect(items("new")).toEqual(["traces_v2", "vector_search"]);
        expect(find("-new").text()).not.toContain("legacy_beta");
        expect(find("-new").text()).toContain("New after your license · 2");
        expect(find("-summary").text()).toBe(
          "Your license unlocks 1 of 3 paid features. 3 free features are always included.",
        );
      });

      it("hides the group when New is empty", async () => {
        await mountWith(licensed, { ...configFeatures, legacy_beta: "hidden" });

        expect(find("-new").exists()).toBe(false);
      });

      it("hides the group without a feature definition", async () => {
        await mountWith({ features: ["sso"] }, withNew);

        expect(find("-new").exists()).toBe(false);
      });

      it("hides the group without a features list", async () => {
        await mountWith({ feature_definition: featureDefinition }, withNew);

        expect(find("-new").exists()).toBe(false);
      });

      it("shows enabled keys with the free dot and locked keys with a lock", async () => {
        await mountWith(licensed, withNew);
        const icons = find("-new")
          .findAll("li")
          .map((li: any) => li.findComponent({ name: "OIcon" }).exists());

        expect(icons).toEqual([false, true]);
        expect(find("-new").find("li .lock-chip").exists()).toBe(true);
      });

      it("shows request access when only a New key is locked and opens the license page", async () => {
        const allPaid = { features: ["sso", "ai", "rbac"], feature_definition: featureDefinition };
        await mountWith(allPaid, { ...configFeatures, traces_v2: "enabled" });
        expect(find("-request-access").exists()).toBe(false);

        wrapper.unmount();
        await mountWith(allPaid, withNew);
        const open = vi.spyOn(window, "open").mockReturnValue(null);
        await find("-request-access").trigger("click");

        expect(open).toHaveBeenCalledWith(
          licenseUrl.replace("features=sso", "features=ai%2Crbac%2Csso"),
          "_blank",
        );
        open.mockRestore();
      });

      it("filters to the New group with its tab and covers it in search", async () => {
        await mountWith(licensed, withNew);

        expect(find("-filter").text()).toContain("All 8");
        expect(find("-filter").text()).toContain("New 2");
        await selectTab("new");
        expect(items("new")).toEqual(["traces_v2", "vector_search"]);
        expect(find("-unlocked").exists()).toBe(false);
        expect(find("-missing").exists()).toBe(false);
        expect(find("-free").exists()).toBe(false);

        await selectTab("all");
        wrapper.findComponent({ name: "OSearchInput" }).vm.$emit("update:modelValue", "VECTOR");
        await flushPromises();
        expect(items("new")).toEqual(["vector_search"]);
        expect(find("-free").exists()).toBe(false);
      });

      it("orders groups and filter tabs unlocked, missing, new, free", async () => {
        await mountWith(licensed, withNew);
        const order = (prefix: string, ids: string[]) =>
          wrapper
            .findAll(`[data-test^=${prefix}]`)
            .map((el: any) => el.attributes("data-test").slice(prefix.length))
            .filter((id: string) => ids.includes(id));

        expect(order("settings-license-features-", ["unlocked", "missing", "new", "free"])).toEqual(
          ["unlocked", "missing", "new", "free"],
        );
        expect(
          order("settings-license-features-filter-", ["all", "unlocked", "missing", "new", "free"]),
        ).toEqual(["all", "unlocked", "missing", "new", "free"]);
      });

      it("cuts list keys with an overflow-only tooltip instead of a title or breaking them", async () => {
        await mountWith(licensed, withNew);
        const label = find("-new").find("li [data-test=o-truncated-text]");

        expect(label.text()).toBe("traces_v2");
        expect(label.attributes("title")).toBeUndefined();
        expect(label.classes()).not.toContain("break-all");
      });

      it("has no New tab when New is empty", async () => {
        await mountWith(licensed);

        expect(find("-filter-new").exists()).toBe(false);
      });

      it("never puts a key in two groups", async () => {
        await mountWith({ ...licensed, features: ["sso", "vector_search"] }, withNew);
        const all = ["unlocked", "missing", "free", "new"].flatMap((group) => items(group));

        expect(new Set(all).size).toBe(all.length);
        expect(items("unlocked")).toEqual(["sso", "vector_search"]);
        expect(items("new")).toEqual(["traces_v2"]);
      });
    });
  });

  describe("Waiver boundary refetch", () => {
    const now = Date.UTC(2026, 9, 20, 12);
    const unblockEndUs = (now + 1000) * 1000;
    const graceEndUs = (now + 1300) * 1000;
    const decision = {
      search_allowed: true,
      blocks: [],
      exceeded_days: 4,
      allowed_days: 3,
      limit_today_gb: 50,
      used_today_gb: 10,
      waiver_ids_applied: ["unblock"],
    };
    const base = { ...decision, search_allowed: false, waiver_ids_applied: [] };
    const waivers = [
      {
        id: "unblock",
        type: "search_unblock",
        starts_at: (now - 86400000) * 1000,
        ends_at: unblockEndUs,
        note: "Unblock",
      },
      {
        id: "grace",
        type: "report_grace",
        starts_at: (now - 86400000) * 1000,
        ends_at: graceEndUs,
        note: "Grace",
      },
    ];
    const response = (over: Record<string, unknown>) =>
      createAxiosResponse({
        ...mockLicenseData,
        license: { ...mockLicenseData.license, version: 2, limit_breach_allowed_count: 3 },
        decision,
        base,
        waivers,
        evaluated_at: now * 1000,
        ...over,
      });
    const paused = {
      decision: { ...base, blocks: ["usage_over_limit"] },
      evaluated_at: graceEndUs + 1000,
    };
    const search = () => wrapper.find("[data-test=license-status-search]").text();

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(now);
    });
    afterEach(() => vi.useRealTimers());

    it("refetches the licence once after a burst of boundaries and shows the new decision", async () => {
      vi.mocked(licenseServer.get_license)
        .mockResolvedValueOnce(response({}))
        .mockResolvedValue(response(paused));
      wrapper = createWrapper();
      await flushPromises();
      expect(licenseServer.get_license).toHaveBeenCalledTimes(1);
      expect(search()).toContain("Restored by a waiver");

      await vi.advanceTimersByTimeAsync(1500);
      expect(licenseServer.get_license).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      await flushPromises();
      expect(licenseServer.get_license).toHaveBeenCalledTimes(2);
      expect(search()).toContain("Paused");
      expect(search()).not.toContain("Restored by a waiver");

      await vi.advanceTimersByTimeAsync(LICENSE_BOUNDARY_RETRY_MS * 3);
      expect(licenseServer.get_license).toHaveBeenCalledTimes(2);
    });

    it("fetches again while the server decision predates the boundary", async () => {
      vi.mocked(licenseServer.get_license)
        .mockResolvedValueOnce(response({}))
        .mockResolvedValueOnce(response({}))
        .mockResolvedValue(response(paused));
      wrapper = createWrapper();
      await flushPromises();
      await vi.advanceTimersByTimeAsync(2500);
      await flushPromises();
      expect(licenseServer.get_license).toHaveBeenCalledTimes(2);
      expect(search()).toContain("Restored by a waiver");

      await vi.advanceTimersByTimeAsync(LICENSE_BOUNDARY_RETRY_MS);
      await flushPromises();
      expect(licenseServer.get_license).toHaveBeenCalledTimes(3);
      expect(search()).toContain("Paused");
      await vi.advanceTimersByTimeAsync(LICENSE_BOUNDARY_RETRY_MS * 3);
      expect(licenseServer.get_license).toHaveBeenCalledTimes(3);
    });

    const deferred = () => {
      let resolve: (value: AxiosResponse) => void = () => {};
      const promise = new Promise<AxiosResponse>((r) => (resolve = r));
      return { promise, resolve };
    };
    const errorToasts = () =>
      mockToast.mock.calls.filter(([options]) => options?.variant === "error").length;

    it("drops a pending refetch on unmount, including one a boundary set during a refetch", async () => {
      const inFlight = deferred();
      vi.mocked(licenseServer.get_license)
        .mockResolvedValueOnce(response({}))
        .mockReturnValueOnce(inFlight.promise)
        .mockResolvedValue(response({}));
      wrapper = createWrapper();
      await flushPromises();
      await vi.advanceTimersByTimeAsync(2500);
      expect(licenseServer.get_license).toHaveBeenCalledTimes(2);
      wrapper.vm.refetchAtBoundary(graceEndUs);
      inFlight.resolve(response({}));
      await flushPromises();
      wrapper.unmount();
      await vi.advanceTimersByTimeAsync(LICENSE_BOUNDARY_RETRY_MS * 3);
      expect(licenseServer.get_license).toHaveBeenCalledTimes(2);
    });

    it("schedules nothing when a refetch in flight finishes after unmount", async () => {
      const inFlight = deferred();
      vi.mocked(licenseServer.get_license)
        .mockResolvedValueOnce(response({}))
        .mockReturnValueOnce(inFlight.promise)
        .mockResolvedValue(response({}));
      wrapper = createWrapper();
      await flushPromises();
      await vi.advanceTimersByTimeAsync(2500);
      wrapper.unmount();
      inFlight.resolve(response({}));
      await flushPromises();
      await vi.advanceTimersByTimeAsync(LICENSE_BOUNDARY_RETRY_MS * 3);
      expect(licenseServer.get_license).toHaveBeenCalledTimes(2);
    });

    it("keeps a single retry chain when a boundary arrives during a refetch", async () => {
      const inFlight = deferred();
      vi.mocked(licenseServer.get_license)
        .mockResolvedValueOnce(response({}))
        .mockReturnValueOnce(inFlight.promise)
        .mockResolvedValue(response({}));
      wrapper = createWrapper();
      await flushPromises();
      await vi.advanceTimersByTimeAsync(2500);
      expect(licenseServer.get_license).toHaveBeenCalledTimes(2);
      wrapper.vm.refetchAtBoundary(graceEndUs);
      inFlight.resolve(response({}));
      await flushPromises();
      await vi.advanceTimersByTimeAsync(1000);
      expect(licenseServer.get_license).toHaveBeenCalledTimes(3);
      for (let minute = 1; minute <= 3; minute++) {
        await vi.advanceTimersByTimeAsync(LICENSE_BOUNDARY_RETRY_MS);
        expect(licenseServer.get_license).toHaveBeenCalledTimes(3 + minute);
      }
    });

    it("toasts only the first failure of a boundary retry chain", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const gets = () => vi.mocked(licenseServer.get_license).mock.calls.length;
      vi.mocked(licenseServer.get_license)
        .mockResolvedValueOnce(response({}))
        .mockRejectedValue({ response: { status: 503 } });
      wrapper = createWrapper();
      await flushPromises();
      mockToast.mockClear();

      await vi.advanceTimersByTimeAsync(2500 + 5000);
      expect(gets()).toBeGreaterThan(1);
      expect(errorToasts()).toBe(1);

      const userReload = wrapper.vm.reloadLicenseData();
      await vi.advanceTimersByTimeAsync(5000);
      await userReload;
      expect(errorToasts()).toBe(2);

      const beforeRetries = gets();
      await vi.advanceTimersByTimeAsync(LICENSE_BOUNDARY_RETRY_MS * 3);
      expect(gets()).toBeGreaterThan(beforeRetries + 2);
      expect(errorToasts()).toBe(2);

      wrapper.vm.refetchAtBoundary(graceEndUs + 1);
      await vi.advanceTimersByTimeAsync(1000 + 5000);
      expect(errorToasts()).toBe(3);
      await vi.advanceTimersByTimeAsync(LICENSE_BOUNDARY_RETRY_MS * 2);
      expect(errorToasts()).toBe(3);
      consoleErrorSpy.mockRestore();
    });
  });

  describe("Applying a key that makes something worse", () => {
    // Signed with the license test key; all claims are placeholders.
    const SIGNED_KEY =
      "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJPcGVuT2JzZXJ2ZSIsInZlcnNpb24iOjIsImluc3RhbGxhdGlvbl9pZCI6Imluc3RfdGVzdCIsImxpY2Vuc2VfaWQiOiJsaWNfdGVzdCIsImFjdGl2ZSI6dHJ1ZSwiY3JlYXRlZF9hdCI6MTc5MDAwMDAwMDAwMDAwMCwiZXhwaXJlc19hdCI6NDEwMjQ0NDgwMDAwMDAwMCwibXN2IjoiMC4wLjAiLCJjb21wYW55IjoiVGVzdCBDbyIsImFkZHJlc3MiOiIxIFRlc3QgV2F5IiwiY29udGFjdF9uYW1lIjoiVGVzdCBVc2VyIiwiY29udGFjdF9lbWFpbCI6InRlc3RAZXhhbXBsZS5jb20iLCJhZGRpdGlvbmFsX2VtYWlscyI6W10sImJhc2VfdXJscyI6W10sImxpbWl0cyI6eyJJbmdlc3Rpb24iOnsidHlwIjoiUGVyRGF5Q291bnQiLCJ2YWx1ZSI6MTAwfX0sImNvbXBhbnlfaWQiOiIiLCJlbnZpcm9ubWVudF90eXBlIjoiYWlyZ2FwcGVkIiwibGltaXRfYnJlYWNoX2FsbG93ZWRfY291bnQiOjMsImFsbG93X3NlYXJjaF9hZnRlcl9saW1pdF9leGNlZWRlZCI6ZmFsc2UsInZhbGlkYXRvcl91cmwiOiIiLCJ2YWxpZGF0b3JfYXV0aCI6IiIsIm5vX3VzYWdlX3JlcG9ydF9hbGxvd2VkX2R1cmF0aW9uIjo2MDQ4MDAwMDAwMDAsImZlYXR1cmVzIjpbImFpX2Fzc2lzdGFudCJdLCJmZWF0dXJlX2RlZmluaXRpb24iOnsidmVyc2lvbiI6IjEiLCJyZWxlYXNlIjoidGVzdCIsImZlYXR1cmVzIjp7ImFpX2Fzc2lzdGFudCI6eyJkaXNwbGF5X25hbWUiOiJBSSBBc3Npc3RhbnQiLCJnYXRlIjp0cnVlfSwib25jYWxsIjp7ImRpc3BsYXlfbmFtZSI6Ik9uLUNhbGwiLCJnYXRlIjp0cnVlfSwiYWxlcnRzIjp7ImRpc3BsYXlfbmFtZSI6IkFsZXJ0cyIsImdhdGUiOmZhbHNlfX19fQ.k_brgZLB6lFm7Of456aYnKMSQSEnZgzv2ISIMN6sIy2ws5drROQ-suCq4GilBY4Liuo9L36EqxjOzFWFDrd7V42uoYaKDFR8i9swOpkuvkji7OUwqp2_2mNV7S7rp1Vq9fSWWfNRkyanHRnqfjD0H7-6heNf9GEghZ6bWqK00lgtocvsmbj4RpRzFoytSIVbG_SF5Jb8wj22-4ODZeUkDt_9p2d7DKjXt94EUGOZ0plAF2Dmam3R0sMct7c0XY8SYcGbb5vqPpLdLX9oTbmHpNu56tGQxSRYiqJtXj1kxjudg-UqCI_8zi8SDivWIL79xDIRVxGWdXHsJMqTViEnsA";
    const { currentDialog, handleCancel, handleConfirm } = useConfirmDialog();

    const b64url = (claims: object) => btoa(JSON.stringify(claims)).replace(/=+$/, "");
    const keyWith = (claims: object) => `eyJhbGciOiJSUzI1NiJ9.${b64url(claims)}.c2lnbmF0dXJl`;
    const lines = () => currentDialog.value?.lines?.map(String);

    const mountCurrent = async (license: Record<string, unknown> | null) => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse({ ...mockLicenseData, license }),
      );
      vi.mocked(licenseServer.update_license).mockResolvedValue(
        createAxiosResponse({ success: true }),
      );
      store = createStore({
        state: {
          zoConfig: {
            license_server_url: "https://license.example.com",
            feature_names: { oncall: "On-Call", ai_assistant: "AI Assistant" },
            features: {},
          },
        },
      });
      wrapper = mount(License, {
        global: { plugins: [store, i18n], stubs: { LicensePeriod: true, ODialog: ODialogStub } },
      });
      await flushPromises();
    };

    const allFeatures = {
      ...mockLicenseData.license,
      expires_at: 4200000000000000,
      limits: { Ingestion: { typ: "Unlimited", value: 0 } },
    };

    afterEach(() => handleCancel());

    it("decodes a real signed key and names every loss in a destructive dialog", async () => {
      await mountCurrent(allFeatures);

      void wrapper.vm.updateLicense({ licenseKey: SIGNED_KEY });
      await flushPromises();

      expect(currentDialog.value).toMatchObject({
        title: "Apply this license key?",
        message: "This key replaces your current license.",
        linesDataTest: "license-key-losses",
        confirmLabel: "Yes, update license",
        cancelLabel: "No, keep current",
        confirmVariant: "destructive",
        focusCancel: true,
      });
      const date = (us: number) =>
        new Date(us / 1000).toLocaleDateString("en-us", {
          year: "numeric",
          month: "short",
          day: "numeric",
        });
      expect(lines()).toEqual([
        "You will lose: On-Call",
        "Daily limit goes from Unlimited to 100 GB/day",
        `Expiry moves from ${date(4200000000000000)} to ${date(4102444800000000)}`,
      ]);
    });

    it("cancel sends no POST and leaves the form", async () => {
      await mountCurrent(allFeatures);
      wrapper.vm.showUpdateForm = true;

      const applying = wrapper.vm.updateLicense({ licenseKey: SIGNED_KEY });
      await flushPromises();
      handleCancel();
      await applying;

      expect(licenseServer.update_license).not.toHaveBeenCalled();
      expect(wrapper.vm.showUpdateForm).toBe(true);

      void wrapper.vm.updateLicense({ licenseKey: SIGNED_KEY });
      await flushPromises();
      expect(currentDialog.value).not.toBeNull();
    });

    it("confirm sends the POST", async () => {
      await mountCurrent(allFeatures);

      const applying = wrapper.vm.updateLicense({ licenseKey: SIGNED_KEY });
      await flushPromises();
      handleConfirm();
      await applying;

      expect(licenseServer.update_license).toHaveBeenCalledWith(SIGNED_KEY);
    });

    it("an upgrade sends the POST with no dialog", async () => {
      await mountCurrent({
        ...mockLicenseData.license,
        expires_at: 1000,
        features: ["ai_assistant"],
        limits: { Ingestion: { typ: "PerDayCount", value: 50 } },
      });

      await wrapper.vm.updateLicense({ licenseKey: SIGNED_KEY });

      expect(currentDialog.value).toBeNull();
      expect(licenseServer.update_license).toHaveBeenCalledWith(SIGNED_KEY);
    });

    it("warns about an expired first key", async () => {
      await mountCurrent(null);
      const expiredKey = keyWith({ expires_at: 1000000000000000 });

      const applying = wrapper.vm.updateLicense({ licenseKey: expiredKey });
      await flushPromises();

      expect(lines()).toEqual([
        expect.stringMatching(/^This key expired on .* The free limit of 50 GB\/day will apply\.$/),
      ]);
      handleConfirm();
      await applying;
      expect(licenseServer.update_license).toHaveBeenCalledWith(expiredKey);
    });

    it.each([
      ["no separators", "not-a-key"],
      ["a payload that is not base64", "a.%%.c"],
      ["a payload that is not JSON", `a.${btoa("nope")}.c`],
      ["a payload of null", `a.${btoa("null")}.c`],
      ["features that are not a list", `a.${btoa('{"features":"x","expires_at":1}')}.c`],
    ])("skips the dialog for %s and lets the server answer", async (_name, key) => {
      await mountCurrent(allFeatures);

      await wrapper.vm.updateLicense({ licenseKey: key });

      expect(currentDialog.value).toBeNull();
      expect(licenseServer.update_license).toHaveBeenCalledWith(key);
    });
  });

  describe("Expired Unlimited license", () => {
    it("is not reported as unlimited", async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse({
          ...mockLicenseData,
          expired: true,
          license: {
            ...mockLicenseData.license,
            limits: { Ingestion: { typ: "Unlimited", value: 0 } },
          },
        }),
      );
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.vm.isIngestionUnlimited).toBe(false);
    });
  });

  describe("Usage chart limit line", () => {
    const decision = {
      search_allowed: true,
      blocks: [],
      exceeded_days: 0,
      allowed_days: 3,
      limit_today_gb: null,
      used_today_gb: 0,
      waiver_ids_applied: [],
    };
    const limitLine = async (typ: string, value: number, expired: boolean) => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(
        createAxiosResponse({
          key: "anonymised-key",
          license: { ...mockLicenseData.license, limits: { Ingestion: { typ, value } } },
          installation_id: "inst_test",
          expired,
          ingestion_used: 0,
          ingestion_exceeded: 0,
          waivers: [],
          decision,
          base: decision,
          evaluated_at: 0,
          env_key_active: false,
          env_key_in_use: false,
          can_update_license: true,
        }),
      );
      wrapper = createWrapper();
      await flushPromises();
      return wrapper.vm.chartData.options.series[0].markLine?.data.map(
        (line: { yAxis: number }) => line.yAxis,
      );
    };

    it.each([
      ["a live 200 GB key at its own limit", "PerDayCount", 200, false, [200]],
      ["an expired 200 GB key at the free limit", "PerDayCount", 200, true, [50]],
      ["an expired Unlimited key at the free limit", "Unlimited", 0, true, [50]],
      ["a live Unlimited key without a line", "Unlimited", 0, false, undefined],
    ])("draws %s", async (_name, typ, value, expired, expected) => {
      expect(await limitLine(typ, value, expired)).toEqual(expected);
    });

    it("says the same limit in the summary as the line draws for an expired key", async () => {
      expect(await limitLine("Unlimited", 0, true)).toEqual([50]);

      expect(wrapper.text()).toContain("50 GB of data ingestion per day");
    });

    it("draws the days from zoConfig.ingestion_history in order, in GB", async () => {
      await limitLine("PerDayCount", 200, false);

      const { xAxis, series } = wrapper.vm.chartData.options;
      expect(xAxis.data).toEqual(["1", "2"]);
      expect(series[0].data.map((d: { value: number }) => d.value)).toEqual([2, 3]);
      expect(wrapper.find('[data-test-stub="chart-renderer"]').exists()).toBe(true);
    });

    it("shows no chart when the server sent no ingestion history", async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(mockLicenseData));
      wrapper = createWrapper();
      store.state.zoConfig.ingestion_history = [];
      await flushPromises();

      expect(wrapper.vm.chartData).toBeNull();
      expect(wrapper.find('[data-test-stub="chart-renderer"]').exists()).toBe(false);
    });
  });

  describe("Component Cleanup", () => {
    it("should cleanup properly on unmount", async () => {
      vi.mocked(licenseServer.get_license).mockResolvedValue(createAxiosResponse(mockLicenseData));
      wrapper = createWrapper();
      await flushPromises();

      expect(() => wrapper.unmount()).not.toThrow();
    });
  });
});

describe("makeLicenseSchema", () => {
  const schema = makeLicenseSchema((k: string) => k);

  it("rejects a whitespace-only key (the .trim() rule is load-bearing)", () => {
    // Without .trim() a single space passes .min(1); this guards that.
    expect(schema.safeParse({ licenseKey: "   " }).success).toBe(false);
  });

  it("rejects an empty key", () => {
    expect(schema.safeParse({ licenseKey: "" }).success).toBe(false);
  });

  it("accepts a non-empty key and trims surrounding whitespace", () => {
    const res = schema.safeParse({ licenseKey: "  abc-123  " });
    expect(res.success).toBe(true);
    if (res.success) expect(res.data.licenseKey).toBe("abc-123");
  });
});
