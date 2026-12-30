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

import { mount, flushPromises } from "@vue/test-utils";
import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import OrgStorageEditor from "./OrgStorageEditor.vue";
import i18n from "@/locales";
import { nextTick } from "vue";
import store from "@/test/unit/helpers/store";
import { makeOrgStorageEditorSchema } from "./OrgStorageEditor.schema";

const { mockCreate, mockUpdate, mockGet, mockToast } = vi.hoisted(() => ({
  mockCreate: vi.fn(),
  mockUpdate: vi.fn(),
  mockGet: vi.fn(),
  mockToast: vi.fn(() => vi.fn()),
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: mockToast,
}));

vi.mock("@/services/org_storage", () => ({
  default: {
    get: mockGet,
    create: mockCreate,
    update: mockUpdate,
  },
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

const mockStore = {
  ...store,
  dispatch: vi.fn(),
  state: {
    ...store.state,
    theme: "light",
    selectedOrganization: { identifier: "test-org-123" },
    zoConfig: { ...store.state.zoConfig },
  },
};

vi.mock("vuex", () => ({
  useStore: () => mockStore,
}));

// OStepper / OStep render their slots so both steps' content is available; the
// per-provider fields are still gated by selectedProvider (v-if). OForm /
// OFormInput are real so the provider-discriminated schema actually runs.
const createWrapper = (action: "add" | "edit" = "add") =>
  mount(OrgStorageEditor, {
    props: { action },
    global: {
      plugins: [i18n],
      provide: { store: mockStore },
      stubs: {
        OStepper: { template: "<div><slot /></div>" },
        OStep: { template: "<div><slot /></div>" },
        OPageHeader: { template: "<div><slot name='title' /></div>" },
        OIcon: { template: "<span />" },
        SecretPicker: {
          name: "SecretPicker",
          props: ["destinationUrl", "block", "suggestedName", "dataTest"],
          emits: ["pick"],
          template: `<button type="button" :data-test="dataTest + '-btn'" :data-dest="destinationUrl" @click="$emit('pick', 'byob_key')" />`,
        },
        OButton: {
          template: `<button :data-test="$attrs['data-test']" :type="type" @click="$emit('click', $event)"><slot /></button>`,
          props: ["type", "variant", "disabled"],
          emits: ["click"],
        },
      },
    },
  });

const getForm = (wrapper: any) => wrapper.vm.storageForm.form;

const selectProvider = async (wrapper: any, provider: string) => {
  await wrapper.find(`[data-test="storage-settings-provider-card-${provider}"]`).trigger("click");
  await nextTick();
};

describe("OrgStorageEditor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreate.mockResolvedValue({ data: {} });
    mockUpdate.mockResolvedValue({ data: {} });
    mockGet.mockResolvedValue({ data: { provider: null, data: {} } });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("mounts and shows the provider cards in add mode", () => {
    const wrapper = createWrapper("add");
    expect(wrapper.exists()).toBe(true);
    expect(
      wrapper.find('[data-test="storage-settings-provider-card-AwsCredentials"]').exists(),
    ).toBe(true);
    expect(wrapper.find('[data-test="storage-settings-provider-card-AwsRoleArn"]').exists()).toBe(
      true,
    );
    expect(
      wrapper.find('[data-test="storage-settings-provider-card-GcpServiceAccount"]').exists(),
    ).toBe(true);
  });

  it("renders the AWS credential fields after selecting the provider", async () => {
    const wrapper = createWrapper("add");
    await selectProvider(wrapper, "AwsCredentials");

    expect(wrapper.find('[data-test="storage-settings-bucket-name-input"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="storage-settings-access-key-input"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="storage-settings-secret-key-input"]').exists()).toBe(true);
  });

  it("bridges the selected provider into the form", async () => {
    const wrapper = createWrapper("add");
    await selectProvider(wrapper, "AwsCredentials");
    expect(getForm(wrapper).state.values.selectedProvider).toBe("AwsCredentials");

    await selectProvider(wrapper, "AzureCredentials");
    expect(getForm(wrapper).state.values.selectedProvider).toBe("AzureCredentials");
    expect(
      wrapper
        .find('[data-test="storage-settings-provider-card-AzureCredentials"]')
        .attributes("aria-checked"),
    ).toBe("true");
  });

  describe("Provider-discriminated validation (real OForm)", () => {
    it("blocks submit and does NOT call create when AWS required fields are empty", async () => {
      const wrapper = createWrapper("add");
      await selectProvider(wrapper, "AwsCredentials");

      await getForm(wrapper).handleSubmit();
      await flushPromises();

      expect(getForm(wrapper).state.isValid).toBe(false);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it("creates the AWS config with the correct payload when valid", async () => {
      const wrapper = createWrapper("add");
      await selectProvider(wrapper, "AwsCredentials");

      const form = getForm(wrapper);
      form.setFieldValue("bucket_name", "my-bucket");
      form.setFieldValue("region", "us-east-1");
      form.setFieldValue("access_key", "AKIA123");
      form.setFieldValue("secret_key", "secret123");
      await nextTick();

      await form.handleSubmit();
      await flushPromises();

      expect(mockCreate).toHaveBeenCalledWith("test-org-123", {
        provider: "AwsCredentials",
        data: {
          bucket_name: "my-bucket",
          server_url: "",
          region: "us-east-1",
          access_key: "AKIA123",
          secret_key: "secret123",
        },
      });
    });

    it("blocks submit when AwsRoleArn is missing role_arn / external_id (restored per-provider rules)", async () => {
      const wrapper = createWrapper("add");
      await selectProvider(wrapper, "AwsRoleArn");

      const form = getForm(wrapper);
      form.setFieldValue("bucket_name", "role-bucket");
      form.setFieldValue("region", "us-east-1");
      // role_arn + external_id intentionally left empty
      await nextTick();

      await form.handleSubmit();
      await flushPromises();

      expect(form.state.isValid).toBe(false);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it("creates the AwsRoleArn config when all required fields are present", async () => {
      const wrapper = createWrapper("add");
      await selectProvider(wrapper, "AwsRoleArn");

      const form = getForm(wrapper);
      form.setFieldValue("bucket_name", "role-bucket");
      form.setFieldValue("region", "us-east-1");
      form.setFieldValue("role_arn", "arn:aws:iam::123:role/x");
      form.setFieldValue("external_id", "ext-123");
      await nextTick();

      await form.handleSubmit();
      await flushPromises();

      expect(mockCreate).toHaveBeenCalledWith("test-org-123", {
        provider: "AwsRoleArn",
        data: {
          bucket_name: "role-bucket",
          region: "us-east-1",
          role_arn: "arn:aws:iam::123:role/x",
          external_id: "ext-123",
        },
      });
    });
  });

  describe("Azure provider validation (real OForm)", () => {
    it("blocks submit and does NOT call create when Azure required fields are empty", async () => {
      const wrapper = createWrapper("add");
      await selectProvider(wrapper, "AzureCredentials");

      await getForm(wrapper).handleSubmit();
      await flushPromises();

      expect(getForm(wrapper).state.isValid).toBe(false);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it("creates the Azure config with the correct payload when valid", async () => {
      const wrapper = createWrapper("add");
      await selectProvider(wrapper, "AzureCredentials");

      const form = getForm(wrapper);
      form.setFieldValue("storage_account", "myaccount");
      form.setFieldValue("bucket_name", "az-bucket");
      form.setFieldValue("secret_key", "az-secret");
      await nextTick();

      await form.handleSubmit();
      await flushPromises();

      expect(mockCreate).toHaveBeenCalledWith("test-org-123", {
        provider: "AzureCredentials",
        data: {
          bucket_name: "az-bucket",
          server_url: "",
          storage_account: "myaccount",
          secret_key: "az-secret",
        },
      });
    });
  });

  describe("Provider switch reset (④c dependent-field side-effect)", () => {
    it("clears the previous provider's credentials when the provider changes", async () => {
      const wrapper = createWrapper("add");
      await selectProvider(wrapper, "AwsCredentials");

      const form = getForm(wrapper);
      form.setFieldValue("bucket_name", "aws-bucket");
      form.setFieldValue("access_key", "AKIA-should-clear");
      form.setFieldValue("secret_key", "secret-should-clear");
      await nextTick();
      // sanity: the credentials are set before the provider switch
      expect(form.state.values.access_key).toBe("AKIA-should-clear");

      // Switching the provider fires the create-mode watch → form.reset(blank),
      // wiping the previous provider's credentials (the rulebook's ④c side-effect).
      await selectProvider(wrapper, "AwsRoleArn");
      await flushPromises();

      const values = getForm(wrapper).state.values;
      expect(values.selectedProvider).toBe("AwsRoleArn");
      expect(values.access_key).toBe("");
      expect(values.secret_key).toBe("");
      expect(values.bucket_name).toBe("");
    });
  });

  describe("Secret refs in credential fields", () => {
    it("offers the picker on the AWS keys, aimed at the S3 endpoint", async () => {
      const wrapper = createWrapper("add");
      await selectProvider(wrapper, "AwsCredentials");
      getForm(wrapper).setFieldValue("region", "eu-west-1");
      await flushPromises();
      const secretBtn = wrapper.find('[data-test="storage-settings-secret-key-picker-btn"]');
      expect(wrapper.find('[data-test="storage-settings-access-key-picker-btn"]').exists()).toBe(
        true,
      );
      expect(secretBtn.attributes("data-dest")).toBe("https://s3.eu-west-1.amazonaws.com");
    });

    it("saves a picked secret key as a ref", async () => {
      const wrapper = createWrapper("add");
      await selectProvider(wrapper, "AwsCredentials");
      const form = getForm(wrapper);
      form.setFieldValue("bucket_name", "my-bucket");
      form.setFieldValue("region", "us-east-1");
      form.setFieldValue("access_key", "AKIA123");
      await flushPromises();
      await wrapper.find('[data-test="storage-settings-secret-key-picker-btn"]').trigger("click");
      await flushPromises();
      expect(
        wrapper.find('[data-test="storage-settings-secret-key-input"] input').attributes("type"),
      ).toBe("text");

      await form.handleSubmit();
      await flushPromises();
      expect(mockCreate).toHaveBeenCalledWith(
        "test-org-123",
        expect.objectContaining({
          data: expect.objectContaining({ secret_key: "{{secrets.BYOB_KEY}}" }),
        }),
      );
    });

    it("offers the picker on the Azure key, aimed at the account endpoint", async () => {
      const wrapper = createWrapper("add");
      await selectProvider(wrapper, "AzureCredentials");
      getForm(wrapper).setFieldValue("storage_account", "acme");
      await flushPromises();
      expect(
        wrapper
          .find('[data-test="storage-settings-secret-key-picker-btn"]')
          .attributes("data-dest"),
      ).toBe("https://acme.blob.core.windows.net");
    });

    it("refuses a ref in the custom endpoint and offers no picker there", async () => {
      const wrapper = createWrapper("add");
      await selectProvider(wrapper, "AwsCredentials");
      expect(wrapper.find('[data-test="storage-settings-server-url-picker-btn"]').exists()).toBe(
        false,
      );
      const res = makeOrgStorageEditorSchema((k: string) => k).safeParse({
        selectedProvider: "AwsCredentials",
        bucket_name: "b",
        access_key: "a",
        secret_key: "s",
        server_url: "https://{{secrets.host}}/",
      });
      expect(res.success).toBe(false);
      const issue = res.success
        ? undefined
        : res.error.issues.find((i) => i.path[0] === "server_url");
      expect(issue?.message).toBe("secrets.ref.error.fieldRefused");
    });

    it("shows the store's refusal when the server rejects a ref", async () => {
      mockCreate.mockRejectedValueOnce({
        response: { status: 400, data: { secret_error: "secret_not_found" } },
      });
      const wrapper = createWrapper("add");
      await selectProvider(wrapper, "AwsCredentials");
      const form = getForm(wrapper);
      form.setFieldValue("bucket_name", "my-bucket");
      form.setFieldValue("access_key", "AKIA123");
      form.setFieldValue("secret_key", "{{secrets.gone}}");
      await form.handleSubmit();
      await flushPromises();
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: "A referenced secret doesn't exist.",
        }),
      );
    });
  });

  describe("GCP provider validation (real OForm)", () => {
    it("renders bucket, project and service account fields — and no server url", async () => {
      const wrapper = createWrapper("add");
      await selectProvider(wrapper, "GcpServiceAccount");

      expect(wrapper.find('[data-test="storage-settings-bucket-name-input"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="storage-settings-project-name-input"]').exists()).toBe(true);
      expect(
        wrapper.find('[data-test="storage-settings-service-account-name-input"]').exists(),
      ).toBe(true);
      // enforce_checks ignores server_url and region for GCP, so neither is offered.
      expect(wrapper.find('[data-test="storage-settings-server-url-input"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="storage-settings-region-input"]').exists()).toBe(false);
    });

    it("blocks submit and does NOT call create when GCP required fields are empty", async () => {
      const wrapper = createWrapper("add");
      await selectProvider(wrapper, "GcpServiceAccount");

      await getForm(wrapper).handleSubmit();
      await flushPromises();

      expect(getForm(wrapper).state.isValid).toBe(false);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it("creates the GCP config with trimmed fields when valid", async () => {
      const wrapper = createWrapper("add");
      await selectProvider(wrapper, "GcpServiceAccount");

      const form = getForm(wrapper);
      form.setFieldValue("bucket_name", " gcp-bucket ");
      form.setFieldValue("project_name", "my-project\t");
      form.setFieldValue("service_account_name", " sa@my-project.iam.gserviceaccount.com ");
      await nextTick();

      await form.handleSubmit();
      await flushPromises();

      expect(mockCreate).toHaveBeenCalledWith("test-org-123", {
        provider: "GcpServiceAccount",
        data: {
          bucket_name: "gcp-bucket",
          project_name: "my-project",
          service_account_name: "sa@my-project.iam.gserviceaccount.com",
        },
      });
    });

    it("flags each missing GCP field individually at the schema level", () => {
      const schema = makeOrgStorageEditorSchema((k: string) => k);
      const res = schema.safeParse({ selectedProvider: "GcpServiceAccount" });
      expect(res.success).toBe(false);
      const paths = res.success ? [] : res.error.issues.map((iss: any) => iss.path.join("."));
      expect(paths).toContain("bucket_name");
      expect(paths).toContain("project_name");
      expect(paths).toContain("service_account_name");
    });

    it("accepts a service account email and rejects a non-email or a secret ref", () => {
      const schema = makeOrgStorageEditorSchema((k: string) => k);
      const parse = (sa: string) =>
        schema.safeParse({
          selectedProvider: "GcpServiceAccount",
          bucket_name: "b",
          project_name: "p",
          service_account_name: sa,
        });

      const bad = parse("not-an-email");
      expect(bad.success).toBe(false);
      expect(bad.success ? [] : bad.error.issues.map((iss: any) => iss.message)).toContain(
        "storage_settings.serviceAccountEmailInvalid",
      );
      expect(parse("sa@my-project.iam.gserviceaccount.com").success).toBe(true);
      for (const sa of [
        "{{secrets.gcp_sa}}",
        "{{secrets.gcp_sa}}@my-project.iam.gserviceaccount.com",
      ]) {
        const ref = parse(sa);
        expect(ref.success ? [] : ref.error.issues.map((iss: any) => iss.message)).toEqual([
          "secrets.ref.error.fieldRefused",
        ]);
      }
    });

    it("does not call create when the service account is not an email", async () => {
      const wrapper = createWrapper("add");
      await selectProvider(wrapper, "GcpServiceAccount");
      const form = getForm(wrapper);
      form.setFieldValue("bucket_name", "b");
      form.setFieldValue("project_name", "p");
      form.setFieldValue("service_account_name", "not-an-email");
      await nextTick();

      await form.handleSubmit();
      await flushPromises();

      expect(mockCreate).not.toHaveBeenCalled();
    });
  });

  describe("Edit mode", () => {
    it("prefills non-credential fields and calls update on submit", async () => {
      mockGet.mockResolvedValue({
        data: {
          provider: "AwsCredentials",
          data: {
            bucket_name: "existing-bucket",
            region: "eu-west-1",
            server_url: "",
          },
        },
      });

      const wrapper = createWrapper("edit");
      await flushPromises();
      await nextTick();

      const form = getForm(wrapper);
      // Non-credential fields prefilled from the loaded config
      expect(form.state.values.bucket_name).toBe("existing-bucket");
      expect(form.state.values.region).toBe("eu-west-1");

      // Credentials must be entered fresh
      form.setFieldValue("access_key", "new-key");
      form.setFieldValue("secret_key", "new-secret");
      await nextTick();

      await form.handleSubmit();
      await flushPromises();

      expect(mockUpdate).toHaveBeenCalledWith("test-org-123", {
        provider: "AwsCredentials",
        data: {
          bucket_name: "existing-bucket",
          server_url: "",
          region: "eu-west-1",
          access_key: "new-key",
          secret_key: "new-secret",
        },
      });
    });

    it("prefills the AwsRoleArn role arn and external id, and locks bucket + region", async () => {
      mockGet.mockResolvedValue({
        data: {
          provider: "AwsRoleArn",
          data: {
            bucket_name: "role-bucket",
            region: "us-east-1",
            role_arn: "arn:aws:iam::123456789:role/test-role",
            external_id: "ext-123",
          },
        },
      });

      const wrapper = createWrapper("edit");
      await flushPromises();
      await nextTick();

      const form = getForm(wrapper);
      // get_redacted_config masks neither, so both prefill rather than forcing a retype.
      expect(form.state.values.bucket_name).toBe("role-bucket");
      expect(form.state.values.region).toBe("us-east-1");
      expect(form.state.values.role_arn).toBe("arn:aws:iam::123456789:role/test-role");
      expect(form.state.values.external_id).toBe("ext-123");

      // Editing only the external id must not force the ARN to be re-entered.
      form.setFieldValue("external_id", "ext-456");
      await nextTick();

      await form.handleSubmit();
      await flushPromises();

      expect(mockUpdate).toHaveBeenCalledWith("test-org-123", {
        provider: "AwsRoleArn",
        data: {
          bucket_name: "role-bucket",
          region: "us-east-1",
          role_arn: "arn:aws:iam::123456789:role/test-role",
          external_id: "ext-456",
        },
      });
    });

    it("prefills the GCP service account and locks bucket + project", async () => {
      mockGet.mockResolvedValue({
        data: {
          provider: "GcpServiceAccount",
          data: {
            bucket_name: "existing-gcp-bucket",
            project_name: "existing-project",
            service_account_name: "old-sa@existing-project.iam.gserviceaccount.com",
          },
        },
      });

      const wrapper = createWrapper("edit");
      await flushPromises();
      await nextTick();

      const form = getForm(wrapper);
      // The API does not redact service_account_name, so it prefills like external_id.
      expect(form.state.values.bucket_name).toBe("existing-gcp-bucket");
      expect(form.state.values.project_name).toBe("existing-project");
      expect(form.state.values.service_account_name).toBe(
        "old-sa@existing-project.iam.gserviceaccount.com",
      );

      // _merge_gcp_credentials only honours service_account_name on update.
      form.setFieldValue("service_account_name", "new-sa@existing-project.iam.gserviceaccount.com");
      await nextTick();

      await form.handleSubmit();
      await flushPromises();

      expect(mockUpdate).toHaveBeenCalledWith("test-org-123", {
        provider: "GcpServiceAccount",
        data: {
          bucket_name: "existing-gcp-bucket",
          project_name: "existing-project",
          service_account_name: "new-sa@existing-project.iam.gserviceaccount.com",
        },
      });
    });
  });
  it("titles a failed save and keeps the server's reason as the message", async () => {
    const reason = "GCP impersonating service account sa@p.iam failed (403 Forbidden): denied";
    mockCreate.mockRejectedValueOnce({ response: { status: 400, data: { message: reason } } });
    const wrapper = createWrapper("add");
    await selectProvider(wrapper, "GcpServiceAccount");
    const form = getForm(wrapper);
    form.setFieldValue("bucket_name", "b");
    form.setFieldValue("project_name", "p");
    form.setFieldValue("service_account_name", "sa@p.iam");
    await nextTick();

    await form.handleSubmit();
    await flushPromises();

    expect(mockToast).toHaveBeenLastCalledWith({
      variant: "error",
      title: "Couldn't save storage configuration",
      message: reason,
    });
  });

  it("closes its loading toast when the save is refused with a 403", async () => {
    const dismissLoading = vi.fn();
    mockToast.mockReturnValueOnce(dismissLoading);
    mockCreate.mockRejectedValueOnce({ response: { status: 403 } });
    const wrapper = createWrapper("add");
    await selectProvider(wrapper, "AwsCredentials");
    const form = getForm(wrapper);
    form.setFieldValue("bucket_name", "my-bucket");
    form.setFieldValue("region", "us-east-1");
    form.setFieldValue("access_key", "AKIA123");
    form.setFieldValue("secret_key", "secret123");
    await nextTick();

    await form.handleSubmit();
    await flushPromises();

    expect(dismissLoading).toHaveBeenCalledTimes(1);
    expect(mockToast).toHaveBeenCalledTimes(1);
  });
});
