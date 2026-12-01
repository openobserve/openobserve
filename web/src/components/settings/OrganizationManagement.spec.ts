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

import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createRouter, createWebHistory } from "vue-router";
import OrganizationManagement from "./OrganizationManagement.vue";
import { makeAiCreditsSchema, makeExtendTrialSchema } from "./OrganizationManagement.schema";
import i18nInstance from "@/locales";
import type { TranslateFn } from "@/types/i18n";

// Schemas are t-threaded factories; build them once with the real translator.
const schemaT = (i18nInstance.global as any).t as TranslateFn;
const extendTrialSchema = makeExtendTrialSchema(schemaT);
const aiCreditsSchema = makeAiCreditsSchema(schemaT);
import store from "../../test/unit/helpers/store";
import { createI18n } from "vue-i18n";
import enLocaleFull from "@/locales/languages/en-US.json";
import { nextTick } from "vue";
import analytics from "@/services/product_analytics";

// ── Mock toast ──
const mockToastFn = vi.fn().mockReturnValue(vi.fn());
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: any[]) => mockToastFn(...args),
}));

// ── Mock confirm dialog ──
const mockConfirmFn = vi.fn().mockResolvedValue(true);
vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: vi.fn(() => ({
    confirm: mockConfirmFn,
    currentDialog: { value: null },
    handleConfirm: vi.fn(),
    handleCancel: vi.fn(),
    handleUpdateOpen: vi.fn(),
  })),
}));

// ── Mock org_storage service ──
const mockOrgStorageEnable = vi.fn().mockResolvedValue({ data: true });
vi.mock("@/services/org_storage", () => ({
  default: {
    enable: (...args: any[]) => mockOrgStorageEnable(...args),
  },
}));

// ── Mock organizations service ──
vi.mock("@/services/organizations", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      get_admin_org: vi.fn(),
      extend_trial_period: vi.fn(),
      create_external_contract: vi.fn(),
      extend_external_contract: vi.fn(),
      revoke_external_contract: vi.fn(),
      sync_org_contract: vi.fn(),
      get_contract_sync_status: vi.fn(),
      set_quota_usage_limit: vi.fn(),
      resurrect_org: vi.fn(),
      block_org: vi.fn(),
      unblock_org: vi.fn(),
    },
  });
});

vi.mock("@/utils/zincutils", () => ({
  timestampToTimezoneDate: vi.fn((timestamp) => {
    // Always return a valid date string to prevent i18n timestamp validation errors
    if (timestamp && typeof timestamp === "number" && timestamp > 0) {
      return `2023-12-01`;
    }
    return `2023-12-01`; // Fallback for any invalid timestamps
  }),
  getImageURL: vi.fn(() => "http://test.com/image.png"),
  useLocalOrganization: vi.fn(() => null),
  useLocalCurrentUser: vi.fn(() => null),
  useLocalTimezone: vi.fn(() => null),
}));

vi.mock("@/components/shared/grid/NoData.vue", () => ({
  default: {
    name: "NoData",
    template: "<div>No Data</div>",
  },
}));

// Create router for testing
const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/", name: "home", component: { template: "<div>Home</div>" } },
    {
      path: "/general",
      name: "general",
      component: { template: "<div>General</div>" },
    },
  ],
});

// Create i18n instance with all required translations
const i18n = createI18n({
  locale: "en",
  fallbackLocale: "en",
  legacy: false,
  globalInjection: true,
  messages: { en: enLocaleFull },
});

// Stub ODialog so tests are deterministic (no Portal/Reka teleport) and so
// we can assert on forwarded props and emit the click events the component
// listens to (click:primary, click:secondary, update:open).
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
      class="o-dialog-stub"
      data-test="o-dialog-stub"
      :data-open="String(open)"
      :data-size="size"
      :data-title="title"
      :data-sub-title="subTitle"
      :data-primary-label="primaryButtonLabel"
      :data-secondary-label="secondaryButtonLabel"
      v-if="open"
    >
      <slot name="header" />
      <slot />
      <slot name="footer" />
      <button
        data-test="o-dialog-stub-primary"
        @click="$emit('click:primary')"
      >{{ primaryButtonLabel }}</button>
      <button
        data-test="o-dialog-stub-secondary"
        @click="$emit('click:secondary')"
      >{{ secondaryButtonLabel }}</button>
    </div>
  `,
};

// Stub OTable so tests are fast. The stub renders the #cell-actions and
// #cell-status slots for every row in `data` so cell tests find real output.
const OTableStub = {
  name: "OTable",
  inheritAttrs: false,
  props: ["data", "columns", "loading", "rowKey"],
  template: `
    <div data-test="org-management-list-table">
      <slot name="toolbar" />
      <div v-for="(row, idx) in (data || [])" :key="idx" :data-test="'otable-row-' + idx">
        <span :data-test="'otable-status-' + idx"><slot name="cell-status" :row="row" /></span>
        <slot name="cell-actions" :row="row" />
      </div>
      <slot name="empty" v-if="!data || data.length === 0" />
    </div>
  `,
};

describe("OrganizationManagement.vue", () => {
  let wrapper: any;
  let mockGetAdminOrg: any;
  let mockExtendTrialPeriod: any;
  let mockCreateExternalContract: any;
  let mockExtendExternalContract: any;
  let mockRevokeExternalContract: any;
  let mockGetContractStatus: any;
  let mockSyncOrgContract: any;
  let mockSetQuotaUsageLimit: any;

  // Global setup to ensure consistent timestamp behavior across environments
  beforeAll(() => {
    // Set a global base time to prevent CI/CD environment timestamp issues
    process.env.TZ = "UTC";
  });

  afterAll(() => {
    delete process.env.TZ;
  });

  beforeEach(async () => {
    // Reset all mocks
    vi.clearAllMocks();

    // Get the mocked service
    const { default: mockedOrgService } = await import("@/services/organizations");
    mockGetAdminOrg = mockedOrgService.get_admin_org;
    mockExtendTrialPeriod = mockedOrgService.extend_trial_period;
    mockCreateExternalContract = (mockedOrgService as any).create_external_contract;
    mockExtendExternalContract = (mockedOrgService as any).extend_external_contract;
    mockRevokeExternalContract = (mockedOrgService as any).revoke_external_contract;
    mockGetContractStatus = (mockedOrgService as any).get_contract_sync_status;
    mockSyncOrgContract = (mockedOrgService as any).sync_org_contract;
    mockSetQuotaUsageLimit = (mockedOrgService as any).set_quota_usage_limit;

    // Setup default mock responses
    mockGetAdminOrg.mockResolvedValue({ data: { data: [] } });
    mockExtendTrialPeriod.mockResolvedValue({ data: true });
    mockCreateExternalContract?.mockResolvedValue?.({ data: true });
    mockExtendExternalContract?.mockResolvedValue?.({ data: true });
    mockRevokeExternalContract?.mockResolvedValue?.({ data: true });
    mockSetQuotaUsageLimit?.mockResolvedValue?.({
      data: { pool: "synthetics_browser_steps", mode: "free", used: 0, limit: 0, remaining: 0 },
    });

    // Setup default store state
    store.state.selectedOrganization = {
      label: "Meta Organization",
      id: 1,
      identifier: "default",
      user_email: "admin@example.com",
      subscription_type: "premium",
    };

    store.state.zoConfig = {
      ...store.state.zoConfig,
      meta_org: "default",
    };
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
    vi.clearAllTimers();
  });

  const createWrapper = (propsData = {}, extraStubs: Record<string, any> = {}) => {
    return mount(OrganizationManagement, {
      global: {
        plugins: [i18n, store, router],
        stubs: {
          ...extraStubs,
          ODialog: ODialogStub,
          OTable: OTableStub,
          // Stub heavy sub-components that are not under test
          OTooltip: { template: "<span><slot /></span>" },
          OIcon: { template: "<span />" },
          // Keep OInput functional but lightweight — tests use data-test to find it
          OInput: {
            name: "OInput",
            props: ["modelValue", "placeholder", "type"],
            emits: ["update:modelValue"],
            template: `<input
              :data-test="$attrs['data-test']"
              :value="modelValue"
              :placeholder="placeholder"
              :type="type || 'text'"
              @input="$emit('update:modelValue', $event.target.value)"
            />`,
          },
        },
      },
      props: propsData,
    });
  };

  describe("Mount Lifecycle", () => {
    it("should call getData when meta_org matches selected org", async () => {
      const mockResponse = {
        data: { data: [] },
      };
      mockGetAdminOrg.mockResolvedValue(mockResponse);

      wrapper = createWrapper();
      await flushPromises();

      expect(mockGetAdminOrg).toHaveBeenCalledWith("default");
    });

    it("should redirect to general when meta_org doesn't match selected org", async () => {
      const routerPushSpy = vi.spyOn(router, "replace");
      store.state.zoConfig = { ...store.state.zoConfig, meta_org: "different" };

      wrapper = createWrapper();
      await flushPromises();

      expect(routerPushSpy).toHaveBeenCalledWith({
        name: "general",
        query: {
          org_identifier: "default",
        },
      });
    });
  });

  describe("getData Function", () => {
    beforeEach(() => {
      // Prevent onMounted from calling getData so mockToastFn call counts are predictable
      store.state.zoConfig.meta_org = "different_org";
    });

    it("should call mockGetAdminOrg with correct identifier", async () => {
      const mockResponse = { data: { data: [] } };
      mockGetAdminOrg.mockResolvedValue(mockResponse);

      wrapper = createWrapper();
      await wrapper.vm.getData();

      expect(mockGetAdminOrg).toHaveBeenCalledWith("default");
    });

    it("should process organization data correctly", async () => {
      const mockResponse = {
        data: {
          data: [
            {
              id: 1,
              name: "Test Org 1",
              identifier: "test-org-1",
              plan: "1",
              credits_used: 125,
              credits_limit: 5000,
              created_at: 1234567890000000,
              trial_expires_at: 1234567890000000,
            },
            {
              id: 2,
              name: "Test Org 2",
              identifier: "test-org-2",
              plan: "2",
              created_at: 1234567890000000,
              trial_expires_at: 1234567890000000,
            },
          ],
        },
      };
      mockGetAdminOrg.mockResolvedValue(mockResponse);

      wrapper = createWrapper();
      await wrapper.vm.getData();

      expect(wrapper.vm.tabledata).toHaveLength(2);
      expect(wrapper.vm.tabledata[0]).toEqual({
        id: 1,
        name: "Test Org 1",
        identifier: "test-org-1",
        plan: "Pay as you go",
        plan_code: 1,
        billing_provider: "-",
        credits_used: 125,
        credits_limit: 5000,
        browser_steps_used: 0,
        browser_steps_limit: 0,
        protocol_steps_used: 0,
        protocol_steps_limit: 0,
        status_steps_used: 0,
        status_steps_limit: 0,
        created_at: "2023-12-01",
        trial_expires_at: "2023-12-01",
        contract_end_date: 0,
        contract_end_date_display: "-",
        org_storage_enabled: false,
        status: "active",
        deleted_at: null,
        grace_period_days: null,
      });
    });

    it("should carry every synthetics pool from the response into the row", async () => {
      mockGetAdminOrg.mockResolvedValue({
        data: {
          data: [
            {
              id: 1,
              name: "Test Org",
              identifier: "test-org",
              plan: "1",
              created_at: 1701388800000000,
              trial_expires_at: 1701388800000000,
              browser_steps_used: 400,
              browser_steps_limit: 10000,
              protocol_steps_used: 900,
              protocol_steps_limit: 20000,
              status_steps_used: 12000,
              status_steps_limit: 43200,
            },
          ],
        },
      });

      wrapper = createWrapper();
      await wrapper.vm.getData();

      // A dropped field opens the limit dialog at 0, and saving that wipes the grant.
      expect(wrapper.vm.tabledata[0]).toMatchObject({
        browser_steps_used: 400,
        browser_steps_limit: 10000,
        protocol_steps_used: 900,
        protocol_steps_limit: 20000,
        status_steps_used: 12000,
        status_steps_limit: 43200,
      });
    });

    it("should set resultTotal correctly", async () => {
      const mockResponse = {
        data: {
          data: [
            {
              id: 1,
              name: "Test",
              identifier: "test",
              plan: "0",
              created_at: 123,
              trial_expires_at: 456,
            },
          ],
        },
      };
      mockGetAdminOrg.mockResolvedValue(mockResponse);

      wrapper = createWrapper();
      await wrapper.vm.getData();

      expect(wrapper.vm.resultTotal).toBe(1);
    });

    it("should handle API error and show notification", async () => {
      const error = {
        status: 500,
        response: { data: { message: "Server Error" } },
      };
      mockGetAdminOrg.mockRejectedValue(error);

      wrapper = createWrapper();
      await wrapper.vm.getData();
      await flushPromises(); // Wait for async error handling

      expect(wrapper.vm.loading).toBe(false);
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "loading",
          message: "Please wait while loading data...",
        }),
      );
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: "Server Error",
          timeout: 5000,
        }),
      );
    });

    it("should handle API error without response message", async () => {
      const error = { status: 500 };
      mockGetAdminOrg.mockRejectedValue(error);

      wrapper = createWrapper();
      await wrapper.vm.getData();
      await flushPromises(); // Wait for async error handling

      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "loading",
          message: "Please wait while loading data...",
        }),
      );
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: "Failed to fetch organization data. Please try again.",
          timeout: 5000,
        }),
      );
    });

    it("should not show notification for 403 error", async () => {
      const error = { status: 403 };
      mockGetAdminOrg.mockRejectedValue(error);

      wrapper = createWrapper();
      await wrapper.vm.getData();

      // Loading toast is called, but no error toast for 403
      const errorCalls = mockToastFn.mock.calls.filter(
        (call: any[]) => call[0]?.variant === "error",
      );
      expect(errorCalls.length).toBe(0);
    });

    it("should handle empty response data", async () => {
      const mockResponse = { data: { data: [] } };
      mockGetAdminOrg.mockResolvedValue(mockResponse);

      wrapper = createWrapper();
      await wrapper.vm.getData();

      expect(wrapper.vm.tabledata).toEqual([]);
      expect(wrapper.vm.resultTotal).toBe(0);
    });
  });

  describe("getTimestampInMicroseconds Function", () => {
    let mockDateNow: any;
    const fixedTime = 1704067200000; // January 1, 2024 00:00:00 UTC

    beforeEach(() => {
      mockDateNow = vi.spyOn(Date, "now").mockReturnValue(fixedTime);
    });

    afterEach(() => {
      mockDateNow.mockRestore();
    });

    it("should calculate timestamp for 1 week", () => {
      wrapper = createWrapper();
      const result = wrapper.vm.getTimestampInMicroseconds(1);
      const expected = (fixedTime + 7 * 24 * 60 * 60 * 1000) * 1000;

      expect(result).toBe(expected);
    });

    it("should handle zero weeks", () => {
      wrapper = createWrapper();
      const result = wrapper.vm.getTimestampInMicroseconds(0);
      const expected = fixedTime * 1000;

      expect(result).toBe(expected);
    });

    it("should handle negative weeks", () => {
      wrapper = createWrapper();
      const result = wrapper.vm.getTimestampInMicroseconds(-1);
      const expected = (fixedTime - 7 * 24 * 60 * 60 * 1000) * 1000;

      expect(result).toBe(expected);
    });
  });

  describe("updateTrialPeriod Function", () => {
    beforeEach(() => {
      // Prevent onMounted from calling getData so mockToastFn call counts are predictable
      store.state.zoConfig.meta_org = "different_org";
    });

    it("should call extend_trial_period with correct payload", async () => {
      const mockResponse = { data: true };
      mockExtendTrialPeriod.mockResolvedValue(mockResponse);

      const fixedTime = 1704067200000; // January 1, 2024 00:00:00 UTC
      const mockDateNow = vi.spyOn(Date, "now").mockReturnValue(fixedTime);

      wrapper = createWrapper();
      await wrapper.vm.updateTrialPeriod("test-org", 2);

      const expectedPayload = {
        new_end_date: (fixedTime + 2 * 7 * 24 * 60 * 60 * 1000) * 1000,
        org_id: "test-org",
      };

      expect(mockExtendTrialPeriod).toHaveBeenCalledWith("default", expectedPayload);
      expect(analytics.track).toHaveBeenCalledWith("org_management_trial_extended");

      mockDateNow.mockRestore();
    });

    it("should show success notification", async () => {
      const mockResponse = { data: true };
      mockExtendTrialPeriod.mockResolvedValue(mockResponse);
      mockGetAdminOrg.mockResolvedValue({ data: { data: [] } });

      wrapper = createWrapper();

      await wrapper.vm.updateTrialPeriod("test-org", 2);

      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "success",
          message: "Trial period extended successfully.",
        }),
      );
    });

    it("should close dialog after success", async () => {
      const mockResponse = { data: true };
      mockExtendTrialPeriod.mockResolvedValue(mockResponse);
      mockGetAdminOrg.mockResolvedValue({ data: { data: [] } });

      wrapper = createWrapper();
      wrapper.vm.extendTrialPrompt = true;
      wrapper.vm.extendTrialDataRow = { id: 1 };
      wrapper.vm.extendedTrial = 3;

      await wrapper.vm.updateTrialPeriod("test-org", 2);

      expect(wrapper.vm.extendTrialPrompt).toBe(false);
      expect(wrapper.vm.extendTrialDataRow).toEqual({});
      expect(wrapper.vm.extendedTrial).toBe(1);
    });

    it("should call getData after success", async () => {
      const mockResponse = { data: true };
      mockExtendTrialPeriod.mockResolvedValue(mockResponse);
      mockGetAdminOrg.mockResolvedValue({
        data: { data: [{ id: 1, name: "Test Org" }] },
      });

      wrapper = createWrapper();

      // Clear any potential mock calls from initial setup
      mockGetAdminOrg.mockClear();

      await wrapper.vm.updateTrialPeriod("test-org", 2);
      await flushPromises(); // Wait for async completion

      // Verify getData was called indirectly by checking mockGetAdminOrg was called again
      expect(mockGetAdminOrg).toHaveBeenCalledTimes(1);
    });

    it("should handle API error and show notification", async () => {
      const error = {
        status: 500,
        response: { data: { message: "Extension failed" } },
      };
      mockExtendTrialPeriod.mockRejectedValue(error);

      wrapper = createWrapper();

      await wrapper.vm.updateTrialPeriod("test-org", 2);
      await flushPromises(); // Wait for async error handling

      expect(wrapper.vm.loading).toBe(false);
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "loading",
          message: "Please wait while processing trial period extension request...",
        }),
      );
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: "Extension failed",
          timeout: 5000,
        }),
      );
    });

    it("should handle API error without response message", async () => {
      const error = { status: 500 };
      mockExtendTrialPeriod.mockRejectedValue(error);

      wrapper = createWrapper();

      await wrapper.vm.updateTrialPeriod("test-org", 2);
      await flushPromises(); // Wait for async error handling

      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "loading",
          message: "Please wait while processing trial period extension request...",
        }),
      );
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: "Failed to extend trial period. Please try again.",
          timeout: 5000,
        }),
      );
    });

    it("should not show notification for 403 error", async () => {
      const error = { status: 403 };
      mockExtendTrialPeriod.mockRejectedValue(error);

      wrapper = createWrapper();
      await wrapper.vm.updateTrialPeriod("test-org", 2);

      // Loading toast is called, but no error toast for 403
      const errorCalls = mockToastFn.mock.calls.filter(
        (call: any[]) => call[0]?.variant === "error",
      );
      expect(errorCalls.length).toBe(0);
    });

    it("should handle response without data", async () => {
      const mockResponse = { data: false };
      mockExtendTrialPeriod.mockResolvedValue(mockResponse);

      wrapper = createWrapper();
      await wrapper.vm.updateTrialPeriod("test-org", 2);

      expect(wrapper.vm.loading).toBe(false);
      // Only loading notification should have been called (no success toast since data is false)
      const successCalls = mockToastFn.mock.calls.filter(
        (call: any[]) => call[0]?.variant === "success",
      );
      expect(successCalls.length).toBe(0);
    });
  });

  describe("filterData Function", () => {
    const mockRows = [
      { name: "Test Organization", identifier: "test-org", plan: "Free" },
      { name: "Demo Company", identifier: "demo-co", plan: "Enterprise" },
      { name: "Sample Corp", identifier: "sample", plan: "Pay as you go" },
    ];

    it("should filter by organization name (case insensitive)", () => {
      wrapper = createWrapper();
      const result = wrapper.vm.filterData(mockRows, "test");

      expect(result).toHaveLength(1);
      expect(result[0].name).toBe("Test Organization");
    });

    it("should filter by organization identifier (case insensitive)", () => {
      wrapper = createWrapper();
      const result = wrapper.vm.filterData(mockRows, "demo");

      expect(result).toHaveLength(1);
      expect(result[0].identifier).toBe("demo-co");
    });

    it("should filter by plan (case insensitive)", () => {
      wrapper = createWrapper();
      const result = wrapper.vm.filterData(mockRows, "enterprise");

      expect(result).toHaveLength(1);
      expect(result[0].plan).toBe("Enterprise");
    });

    it("should return empty array when no matches", () => {
      wrapper = createWrapper();
      const result = wrapper.vm.filterData(mockRows, "nonexistent");

      expect(result).toHaveLength(0);
    });

    it("should handle null rows", () => {
      wrapper = createWrapper();
      expect(() => {
        wrapper.vm.filterData(null, "test");
      }).toThrow();
    });

    it("should filter visibleRows when filterQuery has a value", () => {
      wrapper = createWrapper();
      wrapper.vm.tabledata = mockRows;
      wrapper.vm.filterQuery = "test";

      const result = wrapper.vm.visibleRows;
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe("Test Organization");
    });
  });

  describe("OTable Cell Actions Rendering", () => {
    it("should render action buttons for a row without billing provider or storage", async () => {
      store.state.zoConfig.meta_org = "default";
      const mockResponse = {
        data: {
          data: [
            {
              id: 1,
              name: "Test Org",
              identifier: "test-org",
              plan: "0",
              created_at: 123456789,
              trial_expires_at: 987654321,
              billing_provider: undefined,
              org_storage_enabled: false,
            },
          ],
        },
      };
      mockGetAdminOrg.mockResolvedValue(mockResponse);

      wrapper = createWrapper();
      await flushPromises();
      await nextTick();

      // Extend trial button should always be present
      expect(wrapper.find('[data-test="otg-management-extend-trial-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="org-management-set-usage-limits-btn"]').exists()).toBe(true);
      // Add contract button should show when billing_provider is "-"
      expect(wrapper.find('[data-test="org-management-add-contract-btn"]').exists()).toBe(true);
      // Storage enable button should show when org_storage_enabled is false
      expect(wrapper.find('[data-test="org-management-storage-enable-btn"]').exists()).toBe(true);
    });

    it("should render revoke and extend contract buttons for no_op billing provider", async () => {
      store.state.zoConfig.meta_org = "default";
      const mockResponse = {
        data: {
          data: [
            {
              id: 1,
              name: "Test Org",
              identifier: "test-org",
              plan: "3",
              created_at: 123456789,
              trial_expires_at: 987654321,
              billing_provider: "no_op",
              org_storage_enabled: false,
              contract_end_date: 1234567890000000,
            },
          ],
        },
      };
      mockGetAdminOrg.mockResolvedValue(mockResponse);

      wrapper = createWrapper();
      await flushPromises();
      await nextTick();

      expect(wrapper.find('[data-test="org-management-extend-contract-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="org-management-revoke-contract-btn"]').exists()).toBe(true);
    });

    describe("contract sync", () => {
      const noOpRow = {
        data: {
          data: [
            {
              id: 1,
              name: "Test Org",
              identifier: "test-org",
              plan: "3",
              created_at: 123456789,
              trial_expires_at: 987654321,
              billing_provider: "no_op",
              org_storage_enabled: false,
              contract_end_date: 1234567890000000,
            },
          ],
        },
      };
      const statusService = () => mockGetContractStatus;
      const syncService = () => mockSyncOrgContract;
      const syncOn = {
        sync_active: true,
        last_success: 1234567890000000,
        last_error: { at: 1234567890000000, message: "license server returned status 500" },
        blocked: [
          { contract_id: "c1", org_id: "acme", ends_at: 2, reason: "org has another subscription" },
        ],
      };

      const mounted = async (status: any) => {
        store.state.zoConfig.meta_org = "default";
        mockGetAdminOrg.mockResolvedValue(noOpRow);
        statusService().mockReset();
        statusService().mockResolvedValue({ data: status });
        wrapper = createWrapper();
        await flushPromises();
        await nextTick();
      };

      it("replaces create, extend and revoke with sync while sync is on", async () => {
        await mounted(syncOn);
        expect(wrapper.find('[data-test="org-management-sync-contract-btn"]').exists()).toBe(true);
        expect(wrapper.find('[data-test="org-management-extend-contract-btn"]').exists()).toBe(
          false,
        );
        expect(wrapper.find('[data-test="org-management-revoke-contract-btn"]').exists()).toBe(
          false,
        );
        expect(wrapper.find('[data-test="org-management-add-contract-btn"]').exists()).toBe(false);
      });

      it("shows the last sync, last error and blocked contracts while sync is on", async () => {
        await mounted(syncOn);
        expect(wrapper.find('[data-test="org-management-contract-last-sync"]').exists()).toBe(true);
        expect(wrapper.find('[data-test="org-management-contract-last-error"]').exists()).toBe(
          true,
        );
        expect(wrapper.find('[data-test="org-management-contract-blocked"]').text()).toContain(
          "acme: org has another subscription",
        );
      });

      it("links a notice to its org's row and offers a sync when the org exists here", async () => {
        await mounted({
          ...syncOn,
          blocked: [
            ...syncOn.blocked,
            { contract_id: "c2", org_id: "test-org", ends_at: 2, reason: "paused" },
          ],
          usage_blocks: [
            { org_id: "test-org", contract_id: "c2", meters: ["query"], until: 1, applied: true },
          ],
        });
        expect(
          wrapper.find('[data-test="org-management-contract-blocked-link-acme"]').exists(),
        ).toBe(false);
        expect(
          wrapper.find('[data-test="org-management-contract-blocked-sync-acme"]').exists(),
        ).toBe(false);
        expect(
          wrapper.find('[data-test="org-management-contract-blocked-test-org"]').text(),
        ).toContain("Test Org: paused");

        await wrapper
          .find('[data-test="org-management-usage-block-link-test-org"]')
          .trigger("click");
        expect(wrapper.vm.filterQuery).toBe("test-org");

        wrapper.vm.filterQuery = "";
        await wrapper
          .find('[data-test="org-management-contract-blocked-link-test-org"]')
          .trigger("click");
        expect(wrapper.vm.filterQuery).toBe("test-org");

        syncService().mockResolvedValue({
          data: { outcome: "unchanged", store_failures: 0, skipped: 0 },
        });
        await wrapper
          .find('[data-test="org-management-contract-blocked-sync-test-org"]')
          .trigger("click");
        await flushPromises();
        expect(syncService()).toHaveBeenCalledWith(expect.anything(), "test-org");
      });

      it("offers each org's overage invoices while sync is on", async () => {
        await mounted(syncOn);
        expect(wrapper.find('[data-test="org-management-contract-invoices-btn"]').exists()).toBe(
          true,
        );
      });

      it("opens the invoices dialog for the row's org", async () => {
        store.state.zoConfig.meta_org = "default";
        mockGetAdminOrg.mockResolvedValue(noOpRow);
        statusService().mockReset();
        statusService().mockResolvedValue({ data: syncOn });
        const InvoicesStub = {
          name: "OrgContractInvoicesDialog",
          props: ["open", "orgId", "orgName"],
          template: `<div data-test="invoices-dialog-stub" :data-open="String(open)" :data-org="orgId" :data-name="orgName" />`,
        };
        wrapper = createWrapper({}, { OrgContractInvoicesDialog: InvoicesStub });
        await flushPromises();
        expect(wrapper.find('[data-test="invoices-dialog-stub"]').exists()).toBe(false);
        await wrapper.find('[data-test="org-management-contract-invoices-btn"]').trigger("click");
        await nextTick();
        const dialog = wrapper.find('[data-test="invoices-dialog-stub"]');
        expect(dialog.attributes("data-open")).toBe("true");
        expect(dialog.attributes("data-org")).toBe("test-org");
        expect(dialog.attributes("data-name")).toBe("Test Org");
      });

      it("lists orgs over a contract limit and says which are only reported", async () => {
        await mounted({
          ...syncOn,
          usage_blocks: [
            {
              org_id: "acme",
              contract_id: "c1",
              meters: ["ingestion", "query"],
              until: 1,
              applied: true,
            },
            { org_id: "beta", contract_id: "c2", meters: ["ai_credits"], until: 1, applied: false },
          ],
        });
        const applied = wrapper.find('[data-test="org-management-usage-block-acme"]').text();
        expect(applied).toContain("acme: Ingestion, Search until");
        expect(applied).not.toContain("reported only");
        expect(wrapper.find('[data-test="org-management-usage-block-beta"]').text()).toContain(
          "(reported only; enforcement is set to notify)",
        );
      });

      it("shows no usage blocks section when there are none", async () => {
        await mounted({ ...syncOn, usage_blocks: [] });
        expect(wrapper.find('[data-test="org-management-usage-blocks"]').exists()).toBe(false);
      });

      it("keeps the old buttons and no panel while sync is off", async () => {
        await mounted({ sync_active: false, last_success: null, last_error: null, blocked: [] });
        expect(wrapper.find('[data-test="org-management-sync-contract-btn"]').exists()).toBe(false);
        expect(wrapper.find('[data-test="org-management-extend-contract-btn"]').exists()).toBe(
          true,
        );
        expect(wrapper.find('[data-test="org-management-contract-invoices-btn"]').exists()).toBe(
          false,
        );
        expect(wrapper.find('[data-test="org-management-revoke-contract-btn"]').exists()).toBe(
          true,
        );
        expect(wrapper.find('[data-test="org-management-contract-sync-status"]').exists()).toBe(
          false,
        );
      });

      it("keeps the old buttons when the status can't be read", async () => {
        store.state.zoConfig.meta_org = "default";
        mockGetAdminOrg.mockResolvedValue(noOpRow);
        statusService().mockReset();
        statusService().mockRejectedValue(new Error("nope"));
        wrapper = createWrapper();
        await flushPromises();
        expect(wrapper.find('[data-test="org-management-extend-contract-btn"]').exists()).toBe(
          true,
        );
      });

      it("syncs the row's org, then reloads the list and status", async () => {
        await mounted(syncOn);
        syncService().mockResolvedValue({ data: { outcome: "removed" } });
        mockGetAdminOrg.mockClear();
        statusService().mockClear();
        await wrapper.find('[data-test="org-management-sync-contract-btn"]').trigger("click");
        await flushPromises();
        expect(syncService()).toHaveBeenCalledWith("default", "test-org");
        expect(mockGetAdminOrg).toHaveBeenCalled();
        expect(statusService()).toHaveBeenCalled();
      });

      it("warns instead of reporting the outcome when a contract wasn't stored", async () => {
        await mounted(syncOn);
        for (const counts of [
          { store_failures: 1, skipped: 0 },
          { store_failures: 0, skipped: 1 },
        ]) {
          syncService().mockResolvedValue({ data: { outcome: "unchanged", ...counts } });
          mockToastFn.mockClear();
          await wrapper.vm.syncContract({ identifier: "test-org" });
          await flushPromises();
          expect(mockToastFn).toHaveBeenCalledWith(
            expect.objectContaining({
              variant: "warning",
              message: expect.stringContaining("couldn't be stored"),
            }),
          );
        }
      });

      it("sends one sync while one is running, however often the button is pressed", async () => {
        await mounted(syncOn);
        let finish: (value: unknown) => void = () => {};
        syncService().mockReset();
        syncService().mockReturnValue(new Promise((resolve) => (finish = resolve)));
        const first = wrapper.vm.syncContract({ identifier: "test-org" });
        await wrapper.vm.syncContract({ identifier: "test-org" });
        expect(syncService()).toHaveBeenCalledTimes(1);
        finish({ data: { outcome: "unchanged" } });
        await first;
        await flushPromises();
      });

      it("says in a neutral toast, naming the org, that it has no active contract", async () => {
        await mounted(syncOn);
        syncService().mockResolvedValue({ data: { outcome: "nothing" } });
        mockToastFn.mockClear();
        await wrapper.vm.syncContract({ identifier: "test-org", name: "Test Org" });
        await flushPromises();
        expect(mockToastFn).toHaveBeenCalledWith(
          expect.objectContaining({
            variant: "info",
            message: "Test Org has no active contract.",
          }),
        );
      });

      it("offers sync on free and contract orgs only, and invoices on contract orgs only", async () => {
        await mounted(syncOn);
        const row = (plan: number) => ({ plan_code: plan });
        expect([0, 1, 2, 3].map((p) => wrapper.vm.canSyncContract(row(p)))).toEqual([
          true,
          false,
          false,
          true,
        ]);
        expect([0, 1, 2, 3].map((p) => wrapper.vm.isContractOrg(row(p)))).toEqual([
          false,
          false,
          false,
          true,
        ]);
      });

      it("marks an org whose usage block is applied as blocked by its usage limit", async () => {
        await mounted({
          ...syncOn,
          usage_blocks: [
            {
              org_id: "test-org",
              contract_id: "c1",
              meters: ["ingestion"],
              until: 1,
              applied: true,
            },
          ],
        });
        expect(
          wrapper.find('[data-test="org-management-usage-blocked-test-org"]').text(),
        ).toContain("Blocked: usage limit");
      });

      it("still reloads the status when a sync fails", async () => {
        await mounted(syncOn);
        syncService().mockRejectedValue({ response: { data: { message: "boom" } } });
        statusService().mockClear();
        await wrapper.vm.syncContract({ identifier: "test-org" });
        await flushPromises();
        expect(statusService()).toHaveBeenCalled();
      });
    });

    it("should render storage enabled button for orgs with storage enabled", async () => {
      store.state.zoConfig.meta_org = "default";
      const mockResponse = {
        data: {
          data: [
            {
              id: 1,
              name: "Test Org",
              identifier: "test-org",
              plan: "0",
              created_at: 123456789,
              trial_expires_at: 987654321,
              billing_provider: "-",
              org_storage_enabled: true,
            },
          ],
        },
      };
      mockGetAdminOrg.mockResolvedValue(mockResponse);

      wrapper = createWrapper();
      await flushPromises();
      await nextTick();

      // Storage enabled button should show when org_storage_enabled is true
      const storageEnabledBtn = wrapper.find('[data-test="org-management-storage-enabled-btn"]');
      expect(storageEnabledBtn.exists()).toBe(true);
      // Storage enable button should NOT show
      const storageEnableBtn = wrapper.find('[data-test="org-management-storage-enable-btn"]');
      expect(storageEnableBtn.exists()).toBe(false);
    });

    it.each([
      ["locked", "lock", true],
      ["enabled", "cloud-upload", false],
    ])(
      "renders Enable BYOB with the %s license as icon %s, disabled=%s",
      async (state, icon, disabled) => {
        store.state.zoConfig.meta_org = "default";
        store.state.zoConfig.features = { byob: state };
        mockGetAdminOrg.mockResolvedValue({
          data: {
            data: [
              {
                id: 1,
                name: "Test Org",
                identifier: "test-org",
                plan: "0",
                created_at: 123456789,
                trial_expires_at: 987654321,
                billing_provider: "-",
                org_storage_enabled: false,
              },
            ],
          },
        });

        wrapper = createWrapper();
        await flushPromises();
        await nextTick();

        const btn = wrapper
          .findAllComponents({ name: "OButton" })
          .find((b) => b.attributes("data-test") === "org-management-storage-enable-btn")!;
        expect(btn.props("iconLeft")).toBe(icon);
        expect(Boolean(btn.props("disabled"))).toBe(disabled);
        store.state.zoConfig.features = {};
      },
    );
  });

  describe("Organization Deletion Status", () => {
    const orgRow = (overrides: Record<string, any> = {}) => ({
      id: 1,
      name: "Test Org",
      identifier: "test-org",
      plan: "0",
      created_at: 123456789,
      trial_expires_at: 987654321,
      billing_provider: "-",
      org_storage_enabled: true,
      ...overrides,
    });

    const mountWithRow = async (row: Record<string, any>) => {
      store.state.zoConfig.meta_org = "default";
      mockGetAdminOrg.mockResolvedValue({ data: { data: [row] } });
      wrapper = createWrapper();
      await flushPromises();
      await nextTick();
    };

    it("should default a row with no status field to active", async () => {
      await mountWithRow(orgRow());
      expect(wrapper.vm.tabledata[0].status).toBe("active");
      expect(wrapper.vm.tabledata[0].deleted_at).toBeNull();
      expect(wrapper.vm.tabledata[0].grace_period_days).toBeNull();
    });

    it("should render the status badge for an active org", async () => {
      await mountWithRow(orgRow({ status: "active" }));
      expect(wrapper.find('[data-test="otable-status-0"]').text()).toBe("Active");
      expect(wrapper.find('[data-test="org-management-resurrect-btn"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="org-management-cleanup-tasks-btn"]').exists()).toBe(false);
    });

    it("should render the pending-deletion badge with the days remaining", async () => {
      const threeDaysAgoMicros = (Date.now() - 3 * 86400000) * 1000;
      await mountWithRow(
        orgRow({
          status: "pending_deletion",
          deleted_at: threeDaysAgoMicros,
          grace_period_days: 10,
        }),
      );
      expect(wrapper.find('[data-test="otable-status-0"]').text()).toBe(
        "Pending deletion — 7 days left",
      );
    });

    it("should fall back to the bare pending label without a grace period", async () => {
      await mountWithRow(orgRow({ status: "pending_deletion" }));
      expect(wrapper.find('[data-test="otable-status-0"]').text()).toBe("Pending deletion");
    });

    it("should show only the resurrect button for a pending_deletion org", async () => {
      await mountWithRow(orgRow({ status: "pending_deletion" }));
      expect(wrapper.find('[data-test="org-management-resurrect-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="org-management-cleanup-tasks-btn"]').exists()).toBe(false);
    });

    it("should show only the cleanup-tasks button for a deleting org", async () => {
      await mountWithRow(orgRow({ status: "deleting" }));
      expect(wrapper.find('[data-test="org-management-cleanup-tasks-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="org-management-resurrect-btn"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="otable-status-0"]').text()).toBe("Deleting");
    });

    it("should open the cleanup dialog targeting the clicked org", async () => {
      await mountWithRow(orgRow({ status: "deleting" }));
      await wrapper.find('[data-test="org-management-cleanup-tasks-btn"]').trigger("click");
      expect(wrapper.vm.showCleanupDialog).toBe(true);
      expect(wrapper.vm.cleanupTargetOrg).toEqual({ id: "test-org", name: "Test Org" });
    });

    it("should resurrect against the configured meta org and refresh the list", async () => {
      const { default: mockedOrgService } = await import("@/services/organizations");
      const mockResurrect = (mockedOrgService as any).resurrect_org;
      mockResurrect.mockResolvedValue({});
      await mountWithRow(orgRow({ status: "pending_deletion" }));
      mockGetAdminOrg.mockClear();
      // meta org is read at call time and must differ from the selected org so
      // the assertion proves resurrect targets zoConfig.meta_org, not the selection.
      store.state.zoConfig.meta_org = "meta-distinct";

      await wrapper.find('[data-test="org-management-resurrect-btn"]').trigger("click");
      await flushPromises();

      expect(mockResurrect).toHaveBeenCalledWith("meta-distinct", "test-org");
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "success", message: "Organization resurrected." }),
      );
      expect(mockGetAdminOrg).toHaveBeenCalled();
    });

    it("should surface the server message when resurrect fails", async () => {
      const { default: mockedOrgService } = await import("@/services/organizations");
      const mockResurrect = (mockedOrgService as any).resurrect_org;
      mockResurrect.mockRejectedValue({ response: { data: { message: "Grace period expired" } } });
      await mountWithRow(orgRow({ status: "pending_deletion" }));

      await wrapper.find('[data-test="org-management-resurrect-btn"]').trigger("click");
      await flushPromises();

      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "error", message: "Grace period expired" }),
      );
    });
  });

  describe("Organization Block Status", () => {
    const orgRow = (overrides: Record<string, any> = {}) => ({
      id: 1,
      name: "Test Org",
      identifier: "test-org",
      plan: "0",
      created_at: 123456789,
      trial_expires_at: 987654321,
      billing_provider: "-",
      org_storage_enabled: true,
      ...overrides,
    });

    // The real overflow menu renders its items only while open; this one renders them inline.
    const menuStubs = {
      ODropdown: { name: "ODropdown", template: "<div><slot name='trigger' /><slot /></div>" },
      ODropdownItem: {
        name: "ODropdownItem",
        emits: ["select"],
        template: `<button @click="$emit('select')"><slot /></button>`,
      },
    };

    const mountWithRow = async (row: Record<string, any>) => {
      store.state.zoConfig.meta_org = "default";
      mockGetAdminOrg.mockResolvedValue({ data: { data: [row] } });
      wrapper = createWrapper({}, menuStubs);
      await flushPromises();
      await nextTick();
    };

    const orgService = async () => (await import("@/services/organizations")).default as any;

    it("should render a distinct Blocked badge with only the unblock action", async () => {
      await mountWithRow(orgRow({ status: "blocked" }));
      const badge = wrapper.findComponent({ name: "OBadge" });
      expect(wrapper.find('[data-test="otable-status-0"]').text()).toBe("Blocked");
      expect(badge.props("variant")).toBe("error-soft");
      expect(wrapper.find('[data-test="org-management-unblock-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="org-management-unblock-btn-menu"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="org-management-block-btn"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="org-management-resurrect-btn"]').exists()).toBe(false);
    });

    it("should keep the Blocked badge apart from active and deletion badges", async () => {
      await mountWithRow(orgRow({ status: "active" }));
      const variants: Record<string, string> = {};
      for (const status of ["active", "blocked", "pending_deletion", "deleting"]) {
        variants[status] = wrapper.vm.statusVariant({ status });
      }
      expect(variants.blocked).not.toBe(variants.active);
      expect(variants.blocked).not.toBe(variants.pending_deletion);
      expect(variants.pending_deletion).toBe(variants.deleting);
    });

    it("should offer block on an active org in the row and the overflow menu", async () => {
      await mountWithRow(orgRow({ status: "active" }));
      expect(wrapper.find('[data-test="org-management-block-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="org-management-block-btn-menu"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="org-management-unblock-btn"]').exists()).toBe(false);
    });

    it.each(["_meta", "default"])("should not offer block on the %s org", async (identifier) => {
      await mountWithRow(orgRow({ status: "active", identifier }));
      expect(wrapper.find('[data-test="org-management-block-btn"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="org-management-block-btn-menu"]').exists()).toBe(false);
    });

    it.each(["pending_deletion", "deleting"])(
      "should offer neither block nor unblock on a %s org",
      async (status) => {
        await mountWithRow(orgRow({ status }));
        expect(wrapper.find('[data-test="org-management-block-btn"]').exists()).toBe(false);
        expect(wrapper.find('[data-test="org-management-unblock-btn"]').exists()).toBe(false);
      },
    );

    it("should block after confirmation against the configured meta org", async () => {
      const mockBlock = (await orgService()).block_org;
      mockBlock.mockResolvedValue({});
      mockConfirmFn.mockResolvedValueOnce(true);
      await mountWithRow(orgRow({ status: "active" }));
      mockGetAdminOrg.mockClear();
      store.state.zoConfig.meta_org = "meta-distinct";

      await wrapper.find('[data-test="org-management-block-btn"]').trigger("click");
      await flushPromises();

      expect(mockConfirmFn).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Block organization",
          messageKeypath: "organization.blockConfirmMessage",
          messageName: "Test Org",
          confirmVariant: "destructive",
        }),
      );
      expect(mockBlock).toHaveBeenCalledWith("meta-distinct", "test-org");
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "success", message: "Organization blocked." }),
      );
      expect(mockGetAdminOrg).toHaveBeenCalled();
    });

    it("should not block when the confirmation is declined", async () => {
      const mockBlock = (await orgService()).block_org;
      mockBlock.mockClear();
      mockConfirmFn.mockResolvedValueOnce(false);
      await mountWithRow(orgRow({ status: "active" }));

      await wrapper.find('[data-test="org-management-block-btn"]').trigger("click");
      await flushPromises();

      expect(mockBlock).not.toHaveBeenCalled();
    });

    it("should surface the server message, or a fallback, when block fails", async () => {
      const mockBlock = (await orgService()).block_org;
      await mountWithRow(orgRow({ status: "active" }));
      mockBlock.mockRejectedValueOnce({ response: { data: { message: "Not active" } } });
      mockConfirmFn.mockResolvedValueOnce(true);
      await wrapper.vm.confirmBlockOrganization(orgRow({ status: "active" }));
      mockBlock.mockRejectedValueOnce({});
      mockConfirmFn.mockResolvedValueOnce(true);
      await wrapper.vm.confirmBlockOrganization(orgRow({ status: "active" }));

      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "error", message: "Not active" }),
      );
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "error", message: "Failed to block." }),
      );
    });

    it("should unblock without confirmation and refresh the list", async () => {
      const mockUnblock = (await orgService()).unblock_org;
      mockUnblock.mockResolvedValue({});
      mockConfirmFn.mockClear();
      await mountWithRow(orgRow({ status: "blocked" }));
      mockGetAdminOrg.mockClear();
      store.state.zoConfig.meta_org = "meta-distinct";

      await wrapper.find('[data-test="org-management-unblock-btn"]').trigger("click");
      await flushPromises();

      expect(mockConfirmFn).not.toHaveBeenCalled();
      expect(mockUnblock).toHaveBeenCalledWith("meta-distinct", "test-org");
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "success", message: "Organization unblocked." }),
      );
      expect(mockGetAdminOrg).toHaveBeenCalled();
    });

    it("should run block and unblock from the overflow menu items", async () => {
      const service = await orgService();
      service.block_org.mockResolvedValue({});
      service.unblock_org.mockResolvedValue({});
      mockConfirmFn.mockResolvedValueOnce(true);
      await mountWithRow(orgRow({ status: "active" }));
      await wrapper.find('[data-test="org-management-block-btn-menu"]').trigger("click");
      await flushPromises();
      wrapper.unmount();
      await mountWithRow(orgRow({ status: "blocked" }));
      await wrapper.find('[data-test="org-management-unblock-btn-menu"]').trigger("click");
      await flushPromises();

      expect(service.block_org).toHaveBeenCalledWith("default", "test-org");
      expect(service.unblock_org).toHaveBeenCalledWith("default", "test-org");
    });

    it("should surface the server message, or a fallback, when unblock fails", async () => {
      const mockUnblock = (await orgService()).unblock_org;
      await mountWithRow(orgRow({ status: "blocked" }));
      mockUnblock.mockRejectedValueOnce({ response: { data: { message: "Not blocked" } } });
      await wrapper.vm.unblockOrganization(orgRow({ status: "blocked" }));
      mockUnblock.mockRejectedValueOnce({});
      await wrapper.vm.unblockOrganization(orgRow({ status: "blocked" }));

      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "error", message: "Not blocked" }),
      );
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "error", message: "Failed to unblock." }),
      );
    });
  });

  describe("Component Rendering", () => {
    it("should render ODialog stub when extendTrialPrompt is true", async () => {
      wrapper = createWrapper();
      wrapper.vm.extendTrialPrompt = true;
      wrapper.vm.extendTrialDataRow = { name: "Test Org" };
      await nextTick();

      const dialogs = wrapper.findAll('[data-test="o-dialog-stub"]');
      expect(dialogs.length).toBeGreaterThanOrEqual(1);
    });

    it("should not render extend trial ODialog stub when extendTrialPrompt is false", async () => {
      wrapper = createWrapper();
      wrapper.vm.extendTrialPrompt = false;
      await nextTick();

      // ODialog stub is rendered only when `open` is truthy
      const openDialogs = wrapper.findAll('[data-test="o-dialog-stub"]');
      // Either contract dialog may be open separately; ensure none for extendTrial
      const titles = openDialogs.map((d: any) => d.attributes("data-title"));
      expect(titles.every((t: string) => !t || !t.startsWith("Extend Trial"))).toBe(true);
    });

    it("should show loading state in table", async () => {
      // Setup store to prevent onMounted from calling getData
      store.state.zoConfig.meta_org = "different_org";

      wrapper = createWrapper();
      wrapper.vm.loading = true;
      await nextTick();

      expect(wrapper.vm.loading).toBe(true);

      // Reset for other tests
      store.state.zoConfig.meta_org = "default";
    });
  });

  describe("ODialog Extend Trial bindings", () => {
    it("should forward title, subTitle and labels to the extend-trial ODialog", async () => {
      wrapper = createWrapper();
      wrapper.vm.extendTrialPrompt = true;
      wrapper.vm.extendTrialDataRow = { name: "Acme", identifier: "acme" };
      wrapper.vm.extendedTrial = 2;
      await nextTick();

      const dialog = wrapper
        .findAll('[data-test="o-dialog-stub"]')
        .find((d: any) => (d.attributes("data-title") || "").startsWith("Extend Trial"));
      expect(dialog?.exists()).toBe(true);
      expect(dialog!.attributes("data-title")).toBe("Extend Trial for Acme");
      expect(dialog!.attributes("data-sub-title")).toBe("Set the new trial extension period.");
      expect(dialog!.attributes("data-primary-label")).toBe("Extend trial by 2 weeks");
      expect(dialog!.attributes("data-secondary-label")).toBe("Cancel");
      expect(dialog!.attributes("data-size")).toBe("sm");
    });

    it("should close the extend-trial dialog when secondary is clicked", async () => {
      wrapper = createWrapper();
      wrapper.vm.extendTrialPrompt = true;
      wrapper.vm.extendTrialDataRow = { name: "Acme", identifier: "acme" };
      await nextTick();

      const dialog = wrapper
        .findAll('[data-test="o-dialog-stub"]')
        .find((d: any) => (d.attributes("data-title") || "").startsWith("Extend Trial"));
      expect(dialog?.exists()).toBe(true);

      await dialog!.find('[data-test="o-dialog-stub-secondary"]').trigger("click");
      expect(wrapper.vm.extendTrialPrompt).toBe(false);
    });

    it("should call updateTrialPeriod when the extend-trial form is submitted (real OForm)", async () => {
      mockExtendTrialPeriod.mockResolvedValue({ data: true });
      wrapper = createWrapper();
      wrapper.vm.toggleExtendTrialDialog({ name: "Acme", identifier: "acme-id" });
      wrapper.vm.extendedTrial = 3;
      await nextTick();

      const form = wrapper.findComponent({ name: "OForm" });
      expect(form.exists()).toBe(true);
      await (form.vm as any).form.handleSubmit();
      await flushPromises();

      expect(mockExtendTrialPeriod).toHaveBeenCalledWith(
        "default",
        expect.objectContaining({ org_id: "acme-id" }),
      );
    });
  });

  describe("usage allowance dialog", () => {
    it("offers one tab per quota pool, carrying the former buttons' selectors", async () => {
      wrapper = createWrapper();
      wrapper.vm.toggleUsageLimitsDialog({ name: "Acme", identifier: "acme" });
      await nextTick();

      // The Actions-column buttons became tabs; the e2e selectors moved with them
      // rather than being dropped. The step tab is now one per grant.
      expect(wrapper.find('[data-test="org-management-set-ai-credits-btn"]').exists()).toBe(true);
      expect(
        wrapper.find('[data-test="org-management-set-synthetics-browser-steps-btn"]').exists(),
      ).toBe(true);
      expect(
        wrapper.find('[data-test="org-management-set-synthetics-protocol-steps-btn"]').exists(),
      ).toBe(true);
    });

    it("defaults to the AI credits tab — the pre-existing behaviour of the icon", async () => {
      wrapper = createWrapper();
      wrapper.vm.toggleUsageLimitsDialog({ name: "Acme", identifier: "acme" });
      await nextTick();

      expect(wrapper.vm.usageLimitsTab).toBe("ai_credits");
    });
  });

  describe("AI credit allowance tab", () => {
    it("opens with the selected organization's current credit limit", async () => {
      wrapper = createWrapper();
      wrapper.vm.toggleUsageLimitsDialog({
        name: "Acme",
        identifier: "acme",
        credits_used: 125,
        credits_limit: 5000,
      });
      await nextTick();

      expect(wrapper.vm.usageLimitsPrompt).toBe(true);
      expect(wrapper.vm.aiCreditsFormDefaults).toEqual({ creditsLimit: 5000 });
      const dialog = wrapper
        .findAll('[data-test="o-dialog-stub"]')
        .find((item: any) => (item.attributes("data-title") || "").startsWith("Set AI Credits"));
      expect(dialog?.attributes("data-title")).toBe("Set AI Credits for Acme");
      expect(dialog?.attributes("data-primary-label")).toBe("Save Credits");
    });

    it("targets the ai_credits pool and updates the row from the response", async () => {
      mockSetQuotaUsageLimit.mockResolvedValue({
        data: { pool: "ai_credits", mode: "free", used: 125, limit: 7500, remaining: 7375 },
      });
      wrapper = createWrapper();
      wrapper.vm.toggleUsageLimitsDialog({
        name: "Acme",
        identifier: "acme",
        credits_used: 125,
        credits_limit: 5000,
      });

      await wrapper.vm.submitAiCredits({ creditsLimit: "7500" } as any);

      // Both pools now go through the pool-parameterised route; the pool is an
      // explicit argument, never implied by the URL.
      expect(mockSetQuotaUsageLimit).toHaveBeenCalledWith("default", "ai_credits", {
        org_id: "acme",
        limit: 7500,
      });
      expect(wrapper.vm.usageLimitsRow.credits_used).toBe(125);
      expect(wrapper.vm.usageLimitsRow.credits_limit).toBe(7500);
      expect(wrapper.vm.usageLimitsPrompt).toBe(false);
      expect(mockToastFn).toHaveBeenCalledWith({
        variant: "success",
        message: "AI credits updated successfully.",
      });
    });

    it("keeps the dialog open and reports an API error", async () => {
      mockSetQuotaUsageLimit.mockRejectedValue({
        response: { data: { message: "limit update failed" } },
      });
      wrapper = createWrapper();
      wrapper.vm.toggleUsageLimitsDialog({
        name: "Acme",
        identifier: "acme",
        credits_used: 125,
        credits_limit: 5000,
      });

      await wrapper.vm.submitAiCredits({ creditsLimit: 7500 });

      expect(wrapper.vm.usageLimitsPrompt).toBe(true);
      expect(wrapper.vm.loading).toBe(false);
      expect(mockToastFn).toHaveBeenCalledWith({
        variant: "error",
        message: "limit update failed",
        timeout: 5000,
      });
    });
  });

  describe("assistant allowance floor", () => {
    it("keeps loading until the forced retry after a 409 below_usage resolves", async () => {
      let finish: (value: unknown) => void = () => {};
      mockSetQuotaUsageLimit
        .mockRejectedValueOnce({
          response: { status: 409, data: { code: "below_usage", used: 900, limit: 500 } },
        })
        .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
      mockConfirmFn.mockResolvedValue(true);
      wrapper = createWrapper();
      wrapper.vm.toggleUsageLimitsDialog({
        name: "Acme",
        identifier: "acme",
        credits_used: 100,
        credits_limit: 5000,
      });
      const pending = wrapper.vm.submitAiCredits({ creditsLimit: 500 });
      await vi.waitFor(() => expect(mockSetQuotaUsageLimit).toHaveBeenCalledTimes(2));
      expect(mockSetQuotaUsageLimit).toHaveBeenLastCalledWith("default", "ai_credits", {
        org_id: "acme",
        limit: 500,
        force: true,
      });
      expect(wrapper.vm.loading).toBe(true);
      finish({ data: { used: 900, limit: 500 } });
      await pending;
      expect(wrapper.vm.loading).toBe(false);
      expect(wrapper.vm.usageLimitsRow.credits_limit).toBe(500);
    });
  });

  describe("synthetics step allowance tab", () => {
    it("opens with the selected organization's current step limit", async () => {
      wrapper = createWrapper();
      wrapper.vm.toggleUsageLimitsDialog(
        {
          name: "Acme",
          identifier: "acme",
          browser_steps_used: 400,
          browser_steps_limit: 10000,
        },
        "synthetics_browser_steps",
      );
      await nextTick();

      expect(wrapper.vm.usageLimitsPrompt).toBe(true);
      expect(wrapper.vm.usageLimitsTab).toBe("synthetics_browser_steps");
      expect(wrapper.vm.syntheticsStepsFormDefaults).toEqual({ stepsLimit: 10000 });
      const dialog = wrapper
        .findAll('[data-test="o-dialog-stub"]')
        .find((item: any) => (item.attributes("data-title") || "").startsWith("Set Browser Steps"));
      expect(dialog?.attributes("data-title")).toBe("Set Browser Steps for Acme");
      expect(dialog?.attributes("data-primary-label")).toBe("Save Steps");
    });

    it("targets the browser step pool and updates the row from the response", async () => {
      mockSetQuotaUsageLimit.mockResolvedValue({
        data: {
          pool: "synthetics_browser_steps",
          mode: "free",
          used: 400,
          limit: 25000,
          remaining: 24600,
        },
      });
      wrapper = createWrapper();
      wrapper.vm.toggleUsageLimitsDialog(
        {
          name: "Acme",
          identifier: "acme",
          browser_steps_used: 400,
          browser_steps_limit: 10000,
        },
        "synthetics_browser_steps",
      );

      await wrapper.vm.submitSyntheticsSteps({ stepsLimit: "25000" } as any);

      // The pool is an explicit argument, not implied by the route: sending
      // this to the AI pool would credit the wrong allowance silently.
      expect(mockSetQuotaUsageLimit).toHaveBeenCalledWith("default", "synthetics_browser_steps", {
        org_id: "acme",
        limit: 25000,
      });
      // Neutral response field names — `credits_*` would be the wrong noun.
      expect(wrapper.vm.usageLimitsRow.browser_steps_used).toBe(400);
      expect(wrapper.vm.usageLimitsRow.browser_steps_limit).toBe(25000);
      expect(wrapper.vm.usageLimitsPrompt).toBe(false);
      expect(mockToastFn).toHaveBeenCalledWith({
        variant: "success",
        message: "Synthetics steps updated successfully.",
      });
    });

    it("writes the protocol grant without disturbing the browser one", async () => {
      mockSetQuotaUsageLimit.mockResolvedValue({
        data: {
          pool: "synthetics_protocol_steps",
          mode: "free",
          used: 90,
          limit: 40000,
          remaining: 39910,
        },
      });
      wrapper = createWrapper();
      wrapper.vm.toggleUsageLimitsDialog(
        {
          name: "Acme",
          identifier: "acme",
          browser_steps_used: 400,
          browser_steps_limit: 10000,
          protocol_steps_used: 90,
          protocol_steps_limit: 20000,
        },
        "synthetics_protocol_steps",
      );

      await wrapper.vm.submitSyntheticsSteps({ stepsLimit: "40000" } as any);

      expect(mockSetQuotaUsageLimit).toHaveBeenCalledWith("default", "synthetics_protocol_steps", {
        org_id: "acme",
        limit: 40000,
      });
      expect(wrapper.vm.usageLimitsRow.protocol_steps_used).toBe(90);
      expect(wrapper.vm.usageLimitsRow.protocol_steps_limit).toBe(40000);
      // The grants are independent: applying this response to the browser pair
      // would overstate that grant and silently strand the protocol one.
      expect(wrapper.vm.usageLimitsRow.browser_steps_used).toBe(400);
      expect(wrapper.vm.usageLimitsRow.browser_steps_limit).toBe(10000);
    });

    it("does not touch the AI pool", async () => {
      mockSetQuotaUsageLimit.mockResolvedValue({
        data: {
          pool: "synthetics_browser_steps",
          mode: "free",
          used: 0,
          limit: 25000,
          remaining: 25000,
        },
      });
      wrapper = createWrapper();
      wrapper.vm.toggleUsageLimitsDialog(
        { name: "Acme", identifier: "acme" },
        "synthetics_browser_steps",
      );

      await wrapper.vm.submitSyntheticsSteps({ stepsLimit: 25000 } as any);

      // Now that both pools share one route, "wrong pool" means the wrong pool
      // argument rather than the wrong endpoint.
      expect(mockSetQuotaUsageLimit).not.toHaveBeenCalledWith(
        "default",
        "ai_credits",
        expect.anything(),
      );
    });

    it("keeps the dialog open and reports an API error", async () => {
      mockSetQuotaUsageLimit.mockRejectedValue({
        response: { data: { message: "step limit update failed" } },
      });
      wrapper = createWrapper();
      wrapper.vm.toggleUsageLimitsDialog(
        {
          name: "Acme",
          identifier: "acme",
          browser_steps_used: 400,
          browser_steps_limit: 10000,
        },
        "synthetics_browser_steps",
      );

      await wrapper.vm.submitSyntheticsSteps({ stepsLimit: 25000 } as any);

      expect(wrapper.vm.usageLimitsPrompt).toBe(true);
      expect(wrapper.vm.loading).toBe(false);
      expect(mockToastFn).toHaveBeenCalledWith({
        variant: "error",
        message: "step limit update failed",
        timeout: 5000,
      });
    });
  });

  describe("ODialog Contract bindings", () => {
    it("should forward title and labels to the contract ODialog when creating", async () => {
      wrapper = createWrapper();
      wrapper.vm.toggleContractDialog({ name: "Acme", identifier: "acme" }, "create");
      await nextTick();

      const dialog = wrapper
        .findAll('[data-test="o-dialog-stub"]')
        .find((d: any) => (d.attributes("data-title") || "").includes("External Contract"));
      expect(dialog?.exists()).toBe(true);
      expect(dialog!.attributes("data-title")).toBe("Create External Contract for Acme");
      expect(dialog!.attributes("data-primary-label")).toBe("Create contract");
      expect(dialog!.attributes("data-secondary-label")).toBe("Cancel");
    });

    it("should forward title and labels to the contract ODialog when extending", async () => {
      wrapper = createWrapper();
      wrapper.vm.toggleContractDialog({ name: "Acme", identifier: "acme" }, "extend");
      await nextTick();

      const dialog = wrapper
        .findAll('[data-test="o-dialog-stub"]')
        .find((d: any) => (d.attributes("data-title") || "").includes("External Contract"));
      expect(dialog?.exists()).toBe(true);
      expect(dialog!.attributes("data-title")).toBe("Extend External Contract for Acme");
      expect(dialog!.attributes("data-primary-label")).toBe("Extend contract");
    });

    it("should close the contract dialog when secondary is clicked", async () => {
      wrapper = createWrapper();
      wrapper.vm.toggleContractDialog({ name: "Acme", identifier: "acme" }, "create");
      await nextTick();

      const dialog = wrapper
        .findAll('[data-test="o-dialog-stub"]')
        .find((d: any) => (d.attributes("data-title") || "").includes("External Contract"));
      expect(dialog?.exists()).toBe(true);

      await dialog!.find('[data-test="o-dialog-stub-secondary"]').trigger("click");
      expect(wrapper.vm.contractPrompt).toBe(false);
    });

    it("should call create_external_contract when the contract form is submitted with a valid date (real OForm)", async () => {
      mockCreateExternalContract?.mockResolvedValue?.({ data: true });
      wrapper = createWrapper();
      wrapper.vm.toggleContractDialog({ name: "Acme", identifier: "acme" }, "create");
      await nextTick();

      // Fill the form-owned date field, then submit through the real OForm.
      await wrapper.find('[data-test="contract-end-date-input"]').setValue("2030-12-31");

      const form = wrapper.findComponent({ name: "OForm" });
      expect(form.exists()).toBe(true);
      await (form.vm as any).form.handleSubmit();
      await flushPromises();

      expect(mockCreateExternalContract).toHaveBeenCalledWith(
        "default",
        expect.objectContaining({ org_id: "acme" }),
      );
    });
  });

  describe("toggleContractDialog Function", () => {
    it("should open the contract dialog in create mode", () => {
      wrapper = createWrapper();
      wrapper.vm.toggleContractDialog({ name: "Acme", identifier: "acme" }, "create");

      expect(wrapper.vm.contractPrompt).toBe(true);
      expect(wrapper.vm.contractMode).toBe("create");
      expect(wrapper.vm.contractDataRow).toEqual({
        name: "Acme",
        identifier: "acme",
      });
      // The end date is no longer a component ref — the form re-seeds it to ""
      // on each open (dialog body remounts), proven by the real-OForm gate tests.
    });

    it("should open the contract dialog in extend mode", () => {
      wrapper = createWrapper();
      wrapper.vm.toggleContractDialog({ name: "Beta", identifier: "beta" }, "extend");

      expect(wrapper.vm.contractPrompt).toBe(true);
      expect(wrapper.vm.contractMode).toBe("extend");
      expect(wrapper.vm.contractDataRow).toEqual({
        name: "Beta",
        identifier: "beta",
      });
    });
  });

  describe("submitContract Function", () => {
    beforeEach(() => {
      // Prevent onMounted from calling getData so mockToastFn call counts are predictable
      store.state.zoConfig.meta_org = "different_org";
    });

    // Validation is now schema-driven: an empty end date blocks the submit
    // (the old toast required-guards are gone). Mount the REAL <OForm> and prove
    // the schema gates the submit and the service is NOT called.
    it("blocks the create submit and does not call the service when the end date is empty (real OForm)", async () => {
      wrapper = createWrapper();
      wrapper.vm.toggleContractDialog({ name: "Acme", identifier: "acme" }, "create");
      await nextTick();

      const form = wrapper.findComponent({ name: "OForm" });
      expect(form.exists()).toBe(true);
      await (form.vm as any).form.handleSubmit();
      await flushPromises();

      expect((form.vm as any).form.state.isValid).toBe(false);
      expect(mockCreateExternalContract).not.toHaveBeenCalled();
    });

    it("blocks the extend submit and does not call the service when the end date is empty (real OForm)", async () => {
      wrapper = createWrapper();
      wrapper.vm.toggleContractDialog({ name: "Acme", identifier: "acme" }, "extend");
      await nextTick();

      const form = wrapper.findComponent({ name: "OForm" });
      expect(form.exists()).toBe(true);
      await (form.vm as any).form.handleSubmit();
      await flushPromises();

      expect((form.vm as any).form.state.isValid).toBe(false);
      expect(mockExtendExternalContract).not.toHaveBeenCalled();
    });

    it("should call create_external_contract with the correct payload in create mode", async () => {
      mockCreateExternalContract.mockResolvedValue({ data: true });
      wrapper = createWrapper();
      wrapper.vm.toggleContractDialog({ name: "Acme", identifier: "acme" }, "create");

      await wrapper.vm.submitContract({ contractEndDate: "2030-12-31" });
      await flushPromises();

      expect(mockCreateExternalContract).toHaveBeenCalledTimes(1);
      const [orgArg, payload] = mockCreateExternalContract.mock.calls[0];
      expect(orgArg).toBe("default");
      expect(payload.org_id).toBe("acme");
      expect(typeof payload.end_date).toBe("number");
      expect(payload.end_date).toBeGreaterThan(0);
    });

    it("should close the dialog and refresh data after create success", async () => {
      mockCreateExternalContract.mockResolvedValue({ data: true });
      mockGetAdminOrg.mockResolvedValue({ data: { data: [] } });
      wrapper = createWrapper();

      mockGetAdminOrg.mockClear();

      wrapper.vm.toggleContractDialog({ name: "Acme", identifier: "acme" }, "create");
      await wrapper.vm.submitContract({ contractEndDate: "2030-12-31" });
      await flushPromises();

      expect(wrapper.vm.contractPrompt).toBe(false);
      expect(mockGetAdminOrg).toHaveBeenCalledTimes(1);
    });

    it("should show an error notification when create_external_contract fails", async () => {
      mockCreateExternalContract.mockRejectedValue({
        response: { data: { message: "create failed" } },
      });
      wrapper = createWrapper();
      wrapper.vm.toggleContractDialog({ name: "Acme", identifier: "acme" }, "create");

      await wrapper.vm.submitContract({ contractEndDate: "2030-12-31" });
      await flushPromises();

      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: "create failed",
          timeout: 5000,
        }),
      );
      expect(wrapper.vm.loading).toBe(false);
    });

    it("should fall back to a default message when create_external_contract fails without a message", async () => {
      mockCreateExternalContract.mockRejectedValue({});
      wrapper = createWrapper();
      wrapper.vm.toggleContractDialog({ name: "Acme", identifier: "acme" }, "create");

      await wrapper.vm.submitContract({ contractEndDate: "2030-12-31" });
      await flushPromises();

      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: "Failed to create external contract.",
        }),
      );
    });

    it("should call extend_external_contract with the correct payload in extend mode", async () => {
      mockExtendExternalContract.mockResolvedValue({ data: true });
      wrapper = createWrapper();
      wrapper.vm.toggleContractDialog({ name: "Beta", identifier: "beta" }, "extend");

      await wrapper.vm.submitContract({ contractEndDate: "2030-12-31" });
      await flushPromises();

      expect(mockExtendExternalContract).toHaveBeenCalledTimes(1);
      const [orgArg, payload] = mockExtendExternalContract.mock.calls[0];
      expect(orgArg).toBe("default");
      expect(payload.org_id).toBe("beta");
      expect(typeof payload.new_end_date).toBe("number");
    });

    it("should show an error notification when extend_external_contract fails", async () => {
      mockExtendExternalContract.mockRejectedValue({
        response: { data: { message: "extend failed" } },
      });
      wrapper = createWrapper();
      wrapper.vm.toggleContractDialog({ name: "Beta", identifier: "beta" }, "extend");

      await wrapper.vm.submitContract({ contractEndDate: "2030-12-31" });
      await flushPromises();

      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: "extend failed",
          timeout: 5000,
        }),
      );
    });
  });

  describe("confirmRevokeContract Function", () => {
    beforeEach(() => {
      // Prevent onMounted from calling getData so toast call counts are predictable
      store.state.zoConfig.meta_org = "different_org";
    });

    it("should call confirm with the correct dialog options", async () => {
      wrapper = createWrapper();
      await wrapper.vm.confirmRevokeContract({
        name: "TestOrg",
        identifier: "test-org",
      });

      expect(mockConfirmFn).toHaveBeenCalledWith({
        title: "Revoke External Contract",
        messageKeypath: "settings.organizationManagementPage.revokeConfirmMessage",
        messageName: "TestOrg",
        confirmVariant: "destructive",
      });
    });

    it("should not call revoke_external_contract when confirm is rejected", async () => {
      mockConfirmFn.mockResolvedValueOnce(false);

      wrapper = createWrapper();
      await wrapper.vm.confirmRevokeContract({
        name: "TestOrg",
        identifier: "test-org",
      });

      expect(mockRevokeExternalContract).not.toHaveBeenCalled();
    });

    it("should call revoke_external_contract and show success toast on success", async () => {
      mockConfirmFn.mockResolvedValueOnce(true);
      mockRevokeExternalContract.mockResolvedValue({ data: true });
      mockGetAdminOrg.mockResolvedValue({ data: { data: [] } });

      wrapper = createWrapper();
      await wrapper.vm.confirmRevokeContract({
        name: "TestOrg",
        identifier: "test-org",
      });

      expect(mockRevokeExternalContract).toHaveBeenCalledWith("default", "test-org");
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "success",
          message: "External contract revoked successfully.",
        }),
      );
    });

    it("should show error toast when revoke_external_contract fails", async () => {
      mockConfirmFn.mockResolvedValueOnce(true);
      mockRevokeExternalContract.mockRejectedValue({
        response: { data: { message: "Revoke failed" } },
      });

      wrapper = createWrapper();
      await wrapper.vm.confirmRevokeContract({
        name: "TestOrg",
        identifier: "test-org",
      });
      await flushPromises();

      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: "Revoke failed",
          timeout: 5000,
        }),
      );
    });

    it("should show default error message when revoke_external_contract fails without response", async () => {
      mockConfirmFn.mockResolvedValueOnce(true);
      mockRevokeExternalContract.mockRejectedValue({});

      wrapper = createWrapper();
      await wrapper.vm.confirmRevokeContract({
        name: "TestOrg",
        identifier: "test-org",
      });
      await flushPromises();

      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: "Failed to revoke external contract.",
        }),
      );
    });
  });

  describe("toggleOrgStorage Function", () => {
    beforeEach(() => {
      // Prevent onMounted from calling getData so toast call counts are predictable
      store.state.zoConfig.meta_org = "different_org";
    });

    it("should call confirm with the correct dialog options", async () => {
      wrapper = createWrapper();
      await wrapper.vm.toggleOrgStorage({
        name: "TestOrg",
        identifier: "test-org",
      });

      expect(mockConfirmFn).toHaveBeenCalledWith({
        title: "Enable BYOB",
        message: 'Are you sure you want to enable BYOB for "TestOrg"?',
      });
    });

    it("should not call org storage enable when confirm is rejected", async () => {
      mockConfirmFn.mockResolvedValueOnce(false);

      wrapper = createWrapper();
      await wrapper.vm.toggleOrgStorage({
        name: "TestOrg",
        identifier: "test-org",
      });

      expect(mockOrgStorageEnable).not.toHaveBeenCalled();
    });

    it("should call org storage enable and show success toast on success", async () => {
      mockConfirmFn.mockResolvedValueOnce(true);
      mockOrgStorageEnable.mockResolvedValue({ data: true });
      mockGetAdminOrg.mockResolvedValue({ data: { data: [] } });

      wrapper = createWrapper();
      await wrapper.vm.toggleOrgStorage({
        name: "TestOrg",
        identifier: "test-org",
      });

      expect(mockOrgStorageEnable).toHaveBeenCalledWith("test-org");
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "success",
          message: "Storage settings enabled successfully.",
        }),
      );
    });

    it("should show error toast when org storage enable fails", async () => {
      mockConfirmFn.mockResolvedValueOnce(true);
      mockOrgStorageEnable.mockRejectedValue({
        response: { data: { message: "Enable failed" } },
      });

      wrapper = createWrapper();
      await wrapper.vm.toggleOrgStorage({
        name: "TestOrg",
        identifier: "test-org",
      });
      await flushPromises();

      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: "Enable failed",
          timeout: 5000,
        }),
      );
    });

    it("should show default error message when org storage enable fails without response", async () => {
      mockConfirmFn.mockResolvedValueOnce(true);
      mockOrgStorageEnable.mockRejectedValue({});

      wrapper = createWrapper();
      await wrapper.vm.toggleOrgStorage({
        name: "TestOrg",
        identifier: "test-org",
      });
      await flushPromises();

      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: "Failed to enable storage settings.",
        }),
      );
    });
  });

  describe("formatLastDay Function", () => {
    it("should return '-' for falsy values", () => {
      wrapper = createWrapper();
      expect(wrapper.vm.formatLastDay(0)).toBe("-");
      expect(wrapper.vm.formatLastDay(undefined as any)).toBe("-");
    });

    it("reads the day one microsecond before the end, the contract's last day", async () => {
      const { timestampToTimezoneDate } = await import("@/utils/zincutils");
      wrapper = createWrapper();
      const midnight = Date.UTC(2026, 11, 17) * 1000;
      expect(wrapper.vm.formatLastDay(midnight)).toBe("2023-12-01");
      expect(timestampToTimezoneDate).toHaveBeenCalledWith(midnight - 1, "UTC", "yyyy-MM-dd");
    });
  });

  describe("Extend Trial Dialog Week Selectors", () => {
    it("should select week 2 when the second span is clicked", async () => {
      wrapper = createWrapper();
      wrapper.vm.extendTrialPrompt = true;
      wrapper.vm.extendTrialDataRow = { name: "Test Org" };
      await nextTick();

      // Click the second week span (page = 2)
      const weekSpans = wrapper.findAll('[data-test="o-dialog-stub"] span');
      // Find the span containing "2"
      const week2Span = weekSpans.find((s: any) => s.text().trim() === "2");
      expect(week2Span?.exists()).toBe(true);
      await week2Span!.trigger("click");

      expect(wrapper.vm.extendedTrial).toBe(2);
    });
  });

  describe("Contract Dialog Rendering", () => {
    it("should render the contract dialog with date input and current end date for extend mode", async () => {
      wrapper = createWrapper();
      wrapper.vm.toggleContractDialog(
        { name: "Acme", identifier: "acme", contract_end_date: 1234567890000000 },
        "extend",
      );
      await nextTick();

      const dateInput = wrapper.find('[data-test="contract-end-date-input"]');
      expect(dateInput.exists()).toBe(true);

      // The "Current end date" text should appear in extend mode with a valid contract_end_date
      const currentEndDateText = wrapper.text();
      expect(currentEndDateText).toContain("Current end date");
      expect(currentEndDateText).toContain("2023-12-01");
    });
  });

  describe("Edge Cases", () => {
    it("should handle malformed API response", async () => {
      const mockResponse = { data: null };
      mockGetAdminOrg.mockResolvedValue(mockResponse);

      store.state.zoConfig = { meta_org: "default" };
      store.state.selectedOrganization = { identifier: "default" };

      wrapper = createWrapper();
      await wrapper.vm.getData();

      expect(wrapper.vm.tabledata).toEqual([]);
    });

    it("should handle API response without data property", async () => {
      const mockResponse = {};
      mockGetAdminOrg.mockResolvedValue(mockResponse);

      store.state.zoConfig = { meta_org: "default" };
      store.state.selectedOrganization = { identifier: "default" };

      wrapper = createWrapper();
      await wrapper.vm.getData();

      expect(wrapper.vm.tabledata).toEqual([]);
    });
  });

  describe("Integration Tests", () => {
    it("should complete full extend trial workflow", async () => {
      store.state.zoConfig = { meta_org: "default" };
      store.state.selectedOrganization = { identifier: "default" };

      const getOrgResponse = {
        data: {
          data: [
            {
              id: 1,
              name: "Test Org",
              identifier: "test-org",
              plan: "0",
              created_at: 123456789,
              trial_expires_at: 987654321,
            },
          ],
        },
      };
      const extendResponse = { data: true };

      mockGetAdminOrg.mockResolvedValue(getOrgResponse);
      mockExtendTrialPeriod.mockResolvedValue(extendResponse);

      wrapper = createWrapper();
      await flushPromises();

      const row = wrapper.vm.tabledata[0];
      wrapper.vm.toggleExtendTrialDialog(row);
      expect(wrapper.vm.extendTrialPrompt).toBe(true);

      await wrapper.vm.updateTrialPeriod("test-org", 2);

      expect(wrapper.vm.extendTrialPrompt).toBe(false);
    });

    it("should handle search filtering with real data", async () => {
      store.state.zoConfig = { meta_org: "default" };
      store.state.selectedOrganization = { identifier: "default" };

      const mockResponse = {
        data: {
          data: [
            {
              id: 1,
              name: "Alpha Corp",
              identifier: "alpha",
              plan: "0",
              created_at: 123,
              trial_expires_at: 456,
            },
            {
              id: 2,
              name: "Beta Inc",
              identifier: "beta",
              plan: "1",
              created_at: 123,
              trial_expires_at: 456,
            },
            {
              id: 3,
              name: "Gamma Ltd",
              identifier: "gamma",
              plan: "2",
              created_at: 123,
              trial_expires_at: 456,
            },
          ],
        },
      };
      mockGetAdminOrg.mockResolvedValue(mockResponse);

      wrapper = createWrapper();
      await flushPromises();

      const filtered = wrapper.vm.filterData(wrapper.vm.tabledata, "alpha");
      expect(filtered).toHaveLength(1);
      expect(filtered[0].name).toBe("Alpha Corp");
    });
  });
});

describe("extendTrialSchema", () => {
  it("rejects a week count below 1 (the .min(1) rule)", () => {
    expect(extendTrialSchema.safeParse({ extendedTrial: 0 }).success).toBe(false);
  });

  it("coerces a numeric string and still enforces the minimum", () => {
    // The pill value is bridged in and can arrive as a string.
    expect(extendTrialSchema.safeParse({ extendedTrial: "0" }).success).toBe(false);
    const res = extendTrialSchema.safeParse({ extendedTrial: "2" });
    expect(res.success).toBe(true);
    if (res.success) expect(res.data.extendedTrial).toBe(2);
  });

  it("accepts the in-range pill values 1..4", () => {
    for (const v of [1, 2, 3, 4]) {
      expect(extendTrialSchema.safeParse({ extendedTrial: v }).success).toBe(true);
    }
  });
});

describe("aiCreditsSchema", () => {
  it("accepts a non-negative whole-number credit limit", () => {
    const result = aiCreditsSchema.safeParse({ creditsLimit: "5000" });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.creditsLimit).toBe(5000);
  });

  it("rejects negative and fractional credit limits", () => {
    expect(aiCreditsSchema.safeParse({ creditsLimit: -1 }).success).toBe(false);
    expect(aiCreditsSchema.safeParse({ creditsLimit: 1.5 }).success).toBe(false);
  });

  it("rejects an empty credit limit instead of coercing it to zero", () => {
    expect(aiCreditsSchema.safeParse({ creditsLimit: "" }).success).toBe(false);
  });
});
