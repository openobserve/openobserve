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

import { mount } from "@vue/test-utils";
import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import OrgStorageSettings from "./OrgStorageSettings.vue";
import i18n from "@/locales";
import { nextTick } from "vue";
import store from "@/test/unit/helpers/store";

const { mockGetStorage } = vi.hoisted(() => ({
  mockGetStorage: vi.fn(),
}));

vi.mock("@/services/org_storage", () => ({
  default: {
    get: mockGetStorage,
    create: vi.fn(),
    update: vi.fn(),
    enable: vi.fn(),
  },
}));

const mockStore = {
  ...store,
  dispatch: vi.fn(),
  state: {
    ...store.state,
    selectedOrganization: {
      identifier: "test-org-123",
      label: "Test Organization",
      id: 123,
    },
    theme: "light",
    zoConfig: {
      ...store.state.zoConfig,
      org_storage_enabled: true,
    },
  },
};

vi.mock("vuex", () => ({
  useStore: () => mockStore,
}));

vi.mock("@/aws-exports", () => ({
  default: { isCloud: "false", isEnterprise: "true" },
}));

vi.mock("@/utils/zincutils", async () => {
  const actual = await vi.importActual("@/utils/zincutils");
  return {
    ...actual,
    getImageURL: (path: string) => `/mock/${path}`,
  };
});

const createWrapper = (props = {}, options = {}) => {
  return mount(OrgStorageSettings, {
    props: { ...props },
    global: {
      ...options,
      provide: {
        store: mockStore,
      },
      plugins: [i18n],
      mocks: {
        $t: (key: string) => key,
      },
    },
  });
};

describe("OrgStorageSettings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetStorage.mockResolvedValue({
      data: { provider: null, data: "", created_at: 0, updated_at: 0 },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows loading spinner initially", () => {
    mockGetStorage.mockReturnValue(new Promise(() => {}));
    const wrapper = createWrapper();
    expect(wrapper.find('[data-test="org-storage-settings-loading-indicator"]').exists()).toBe(
      true,
    );
  });

  it("shows empty state when not configured", async () => {
    const wrapper = createWrapper();
    await nextTick();
    await nextTick();

    expect(wrapper.text()).toContain("No bucket configured");
    expect(wrapper.find('[data-test="org-storage-settings-empty-state"]').exists()).toBe(true);
  });

  it("shows editor when configure is clicked", async () => {
    const wrapper = createWrapper();
    await nextTick();
    await nextTick();

    await wrapper.find('[data-test="org-storage-settings-empty-state"] button').trigger("click");
    await nextTick();

    const editor = wrapper.findComponent({ name: "OrgStorageEditor" });
    expect(editor.exists()).toBe(true);
    expect(editor.props("action")).toBe("add");
  });

  it("shows summary card when configured", async () => {
    mockGetStorage.mockResolvedValue({
      data: {
        provider: "AwsCredentials",
        data: {
          bucket_name: "my-bucket",
          server_url: "",
          region: "us-west-1",
          access_key: "AKI123456789",
          secret_key: "secret123",
        },
        created_at: 1777361152043890,
        updated_at: 1777361152043891,
      },
    });

    const wrapper = createWrapper();
    await nextTick();
    await nextTick();

    expect(wrapper.text()).toContain("AWS credentials");
    expect(wrapper.text()).toContain("my-bucket");
    expect(wrapper.text()).toContain("us-west-1");
    expect(wrapper.text()).toContain("AKI123456789");
    expect(wrapper.text()).toContain("secret123");
    expect(wrapper.find('[data-test="storage-settings-update-btn"]').exists()).toBe(true);
  });

  it("shows editor in edit mode when update is clicked", async () => {
    mockGetStorage.mockResolvedValue({
      data: {
        provider: "AwsCredentials",
        data: {
          bucket_name: "my-bucket",
          access_key: "old-key",
          secret_key: "old-secret",
        },
        created_at: 1777361152043890,
        updated_at: 1777361152043891,
      },
    });

    const wrapper = createWrapper();
    await nextTick();
    await nextTick();

    await wrapper.find('[data-test="storage-settings-update-btn"]').trigger("click");
    await nextTick();

    const editor = wrapper.findComponent({ name: "OrgStorageEditor" });
    expect(editor.exists()).toBe(true);
    expect(editor.props("action")).toBe("edit");
  });

  it("shows AwsRoleArn details in summary", async () => {
    mockGetStorage.mockResolvedValue({
      data: {
        provider: "AwsRoleArn",
        data: {
          bucket_name: "role-bucket",
          region: "us-east-1",
          role_arn: "arn:aws:iam::123456789:role/test-role",
          external_id: "ext-123",
        },
        created_at: 1777361152043890,
        updated_at: 1777361152043891,
      },
    });

    const wrapper = createWrapper();
    await nextTick();
    await nextTick();

    expect(wrapper.text()).toContain("AWS role ARN");
    expect(wrapper.text()).toContain("role-bucket");
    expect(wrapper.text()).toContain("us-east-1");
    expect(wrapper.text()).toContain("arn:aws:iam::123456789:role/test-role");
    const externalId = wrapper.find('[data-test="storage-settings-detail-external_id"]');
    expect(externalId.text()).toContain("External ID");
    expect(externalId.text()).toContain("ext-123");
  });

  it("shows AzureCredentials details in summary", async () => {
    mockGetStorage.mockResolvedValue({
      data: {
        provider: "AzureCredentials",
        data: {
          bucket_name: "azure-container",
          server_url: "",
          storage_account: "myaccount",
          secret_key: "********",
        },
        created_at: 1777361152043890,
        updated_at: 1777361152043891,
      },
    });

    const wrapper = createWrapper();
    await nextTick();
    await nextTick();

    const account = wrapper.find('[data-test="storage-settings-detail-storage_account"]');
    expect(account.text()).toContain("Storage account name");
    expect(account.text()).toContain("myaccount");
    expect(wrapper.find('[data-test="storage-settings-detail-secret_key"]').text()).toContain(
      "********",
    );
  });

  it("shows GcpServiceAccount details in summary", async () => {
    mockGetStorage.mockResolvedValue({
      data: {
        provider: "GcpServiceAccount",
        data: {
          bucket_name: "gcp-bucket",
          project_name: "my-project",
          service_account_name: "sa@my-project.iam.gserviceaccount.com",
        },
        created_at: 1777361152043890,
        updated_at: 1777361152043891,
      },
    });

    const wrapper = createWrapper();
    await nextTick();
    await nextTick();

    expect(wrapper.text()).toContain("Google Cloud Storage");
    expect(wrapper.text()).toContain("gcp-bucket");
    expect(wrapper.text()).toContain("my-project");
    expect(wrapper.text()).toContain("sa@my-project.iam.gserviceaccount.com");
    expect(wrapper.text()).toContain("Project ID");
    expect(wrapper.text()).toContain("Service account email");
    expect(wrapper.text()).toContain("Active");
    expect(wrapper.text()).not.toContain("—");
  });
});
