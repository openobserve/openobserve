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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { nextTick } from "vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { queryClient } from "@/composables/query/queryClient";

vi.mock("vue-router", () => ({
  useRouter: () => ({ push: vi.fn(), currentRoute: { value: { query: {} } } }),
  useRoute: () => ({ params: {}, query: {} }),
  onBeforeRouteLeave: vi.fn(),
  onBeforeRouteUpdate: vi.fn(),
}));
vi.mock("@/services/alert_destination", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      create: vi.fn().mockResolvedValue({ data: { code: 200 } }),
      update: vi.fn().mockResolvedValue({ data: { code: 200 } }),
      test: vi.fn().mockResolvedValue({ data: { success: true } }),
      getWithRevision: vi.fn(),
    },
  });
});
vi.mock("@/services/alert_templates", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      get_system_templates: vi.fn().mockResolvedValue({ data: [] }),
      get_by_name: vi.fn().mockResolvedValue({ data: { body: "{}" } }),
    },
  });
});
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn(() => vi.fn()) }));
vi.mock("@/services/users", () => ({
  default: {
    orgUsers: vi.fn().mockResolvedValue({ data: [] }),
    getRoles: vi.fn().mockResolvedValue({ data: [] }),
  },
}));
vi.mock("@/services/reodotdev_analytics", () => ({ useReo: () => ({ track: vi.fn() }) }));
vi.mock("@/services/secrets", () => ({
  default: { list: vi.fn().mockResolvedValue({ data: { secrets: [] } }), create: vi.fn() },
}));

import AddDestination from "@/components/alerts/AddDestination.vue";
import destinationService from "@/services/alert_destination";
import config from "@/aws-exports";

const INSTANCE = "https://acme.service-now.com/api/now/table/incident";
const OLD_BASIC = `Basic ${btoa("o2-integration:hunter2")}`;
const JSON_HEADERS = { "Content-Type": "application/json", Accept: "application/json" };
const BASIC_METADATA = {
  servicenow_auth: "basic",
  servicenow_username: "o2-integration",
  servicenow_password: "{{secrets.SN_PASSWORD}}",
};
// A blank group is sent as "", so the template's placeholder never reaches ServiceNow as text.
const SENT_METADATA = { prebuilt_type: "servicenow", credential_assignmentGroup: "" };
const API_KEY_HEADERS = { "x-sn-apikey": "{{secrets.SN_KEY}}" };

const mountComp = (destination: Record<string, any> | null = null) => {
  vi.mocked(destinationService.getWithRevision).mockResolvedValue({
    destination: destination as any,
    revision: '"r0"',
  });
  return mount(AddDestination, {
    props: { templates: [], destination: destination as any, isAlerts: true },
    global: {
      plugins: [i18n, store],
      stubs: {
        PrebuiltDestinationSelector: {
          name: "PrebuiltDestinationSelector",
          emits: ["select", "update:modelValue"],
          template: "<div />",
        },
        DestinationTestResult: {
          name: "DestinationTestResult",
          props: ["result", "isLoading"],
          template: "<div />",
        },
        AddUser: { template: "<div />" },
        DestinationPreview: { template: "<div />" },
      },
    },
  });
};

const getForm = (w: any) => w.findComponent({ name: "OForm" }).vm.form;
const has = (w: any, id: string) => w.find(`[data-test='${id}']`).exists();
const inputValue = (w: any, id: string) =>
  (w.find(`[data-test='${id}'] input`).element as HTMLInputElement).value;
const headerKeys = (w: any) => getForm(w).state.values.apiHeaders.map((row: any) => row.key);

const setCredentials = async (w: any, credentials: Record<string, string>) => {
  for (const [key, value] of Object.entries(credentials))
    getForm(w).setFieldValue(`credentials.${key}`, value);
  await flushPromises();
};
const openNew = async () => {
  const w = mountComp();
  await flushPromises();
  w.findComponent({ name: "PrebuiltDestinationSelector" }).vm.$emit("select", "servicenow");
  await nextTick();
  getForm(w).setFieldValue("name", "acme-servicenow");
  await setCredentials(w, { instanceUrl: INSTANCE });
  return w;
};
const openSaved = async (headers: Record<string, string>, metadata: Record<string, string>) => {
  const w = mountComp({
    name: "acme-servicenow",
    url: INSTANCE,
    method: "post",
    type: "http",
    template: "prebuilt_servicenow",
    destination_type_name: "servicenow",
    skip_tls_verify: false,
    headers: { ...JSON_HEADERS, ...headers },
    metadata: { prebuilt_type: "servicenow", ...metadata },
  });
  await flushPromises();
  return w;
};
const save = async (w: any) => {
  await getForm(w).handleSubmit();
  await flushPromises();
};
const clickTest = async (w: any) => {
  await w.find("[data-test='destination-test-button']").trigger("click");
  await flushPromises();
};
const created = (): any => vi.mocked(destinationService.create).mock.calls[0][0].data;
const updated = (): any => vi.mocked(destinationService.update).mock.calls[0][0].data;
const tested = (): any => vi.mocked(destinationService.test).mock.calls[0][0].data;

let wrapper: any;

describe("AddDestination ServiceNow sign-in", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.clearAllMocks();
    config.isEnterprise = "true";
  });
  afterEach(() => {
    wrapper?.unmount();
    config.isEnterprise = "false";
  });

  it("W1: keeps today's form and payload on an OSS build", async () => {
    config.isEnterprise = "false";
    wrapper = await openNew();
    expect(has(wrapper, "servicenow-auth-method")).toBe(false);
    await setCredentials(wrapper, { username: "o2-integration", password: "{{secrets.X}}" });
    expect(wrapper.text()).toContain("This field can't hold a secret.");
    await setCredentials(wrapper, { password: "hunter2" });
    await save(wrapper);
    expect(created().headers).toEqual({ ...JSON_HEADERS, Authorization: OLD_BASIC });
    expect(created().metadata).toEqual({ ...SENT_METADATA });
  });

  it("W1: offers both methods on an enterprise build, Username and password first", async () => {
    wrapper = await openNew();
    expect(wrapper.text()).toContain("How OpenObserve signs in");
    expect(getForm(wrapper).state.values.credentials.authMethod).toBe("basic");
    expect(has(wrapper, "servicenow-username-input")).toBe(true);
    await wrapper.find("[data-test='servicenow-auth-method-api-key']").trigger("click");
    await flushPromises();
    expect(has(wrapper, "servicenow-api-key-input")).toBe(true);
    expect(has(wrapper, "servicenow-username-input")).toBe(false);
    expect(has(wrapper, "servicenow-password-input")).toBe(false);
  });

  it.each([
    [
      "W2: a password ref",
      { username: "o2-integration", password: "{{secrets.SN_PASSWORD}}" },
      {},
      BASIC_METADATA,
    ],
    [
      "W2: a typed password",
      { username: "o2-integration", password: "hunter2" },
      { Authorization: OLD_BASIC },
      {},
    ],
    [
      "W3: an API key ref",
      { authMethod: "api_key", apiKeySecret: "{{secrets.SN_KEY}}" },
      API_KEY_HEADERS,
      { servicenow_auth: "api_key" },
    ],
  ])(
    "%s saves, and W6 tests, exactly its own shape",
    async (_n, credentials, headers, metadata) => {
      wrapper = await openNew();
      getForm(wrapper).setFieldValue("apiHeaders", [{ key: "X-Region", value: "eu" }]);
      await setCredentials(wrapper, credentials);
      await clickTest(wrapper);
      await save(wrapper);
      const expected = {
        headers: { ...JSON_HEADERS, "X-Region": "eu", ...headers },
        // W7: exact, so no credential_* key may carry the method or the ref.
        metadata: { ...SENT_METADATA, ...metadata },
      };
      expect(created()).toMatchObject({ url: INSTANCE });
      expect(created().headers).toEqual(expected.headers);
      expect(created().metadata).toEqual(expected.metadata);
      expect(tested().headers).toEqual(expected.headers);
      expect(tested().metadata).toEqual(expected.metadata);
    },
  );

  it.each([
    ["a password ref", { username: "o2", password: "{{secrets.P}}" }, 401, true],
    ["an API key ref", { authMethod: "api_key", apiKeySecret: "{{secrets.K}}" }, 429, true],
    ["a password ref", { username: "o2", password: "{{secrets.P}}" }, 404, undefined],
    ["a typed password", { username: "o2", password: "hunter2" }, 401, undefined],
  ])(
    "Test with %s (%j) answered %d: explained is %s",
    async (_n, credentials, statusCode, explained) => {
      vi.mocked(destinationService.test).mockResolvedValueOnce({
        data: { success: false, statusCode, error: "why" },
      } as any);
      wrapper = await openNew();
      await setCredentials(wrapper, credentials);
      await clickTest(wrapper);
      const { result } = wrapper.findComponent({ name: "DestinationTestResult" }).props();
      expect(result).toMatchObject({ success: false, statusCode, error: "why" });
      expect(result.explained).toBe(explained);
    },
  );

  it.each([
    [
      "W2",
      { username: "o2", password: "x{{secrets.P}}" },
      "Use one secret on its own, with no other text.",
    ],
    ["W3", { authMethod: "api_key", apiKeySecret: "typed-key" }, "Pick a secret."],
    [
      "W6",
      { username: "o2:x", password: "{{secrets.P}}" },
      "The username cannot contain a colon (:).",
    ],
  ])("%s: shows %j as a field error and neither saves nor tests", async (_r, credentials, text) => {
    wrapper = await openNew();
    await setCredentials(wrapper, credentials);
    await clickTest(wrapper);
    expect(destinationService.test).not.toHaveBeenCalled();
    await save(wrapper);
    expect(destinationService.create).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain(text);
  });

  it.each([
    [
      "API key to a password ref",
      [API_KEY_HEADERS, { servicenow_auth: "api_key" }],
      { authMethod: "basic", username: "o2-integration", password: "{{secrets.SN_PASSWORD}}" },
      {},
      BASIC_METADATA,
    ],
    [
      "API key to a typed password",
      [API_KEY_HEADERS, { servicenow_auth: "api_key" }],
      { authMethod: "basic", username: "o2-integration", password: "hunter2" },
      { Authorization: OLD_BASIC },
      {},
    ],
    [
      "a password ref to an API key",
      [{}, BASIC_METADATA],
      { authMethod: "api_key", apiKeySecret: "{{secrets.SN_KEY}}" },
      API_KEY_HEADERS,
      { servicenow_auth: "api_key" },
    ],
    [
      "a password ref to a typed password",
      [{}, BASIC_METADATA],
      { password: "hunter2" },
      { Authorization: OLD_BASIC },
      {},
    ],
    [
      "a typed password to a ref",
      [{ Authorization: OLD_BASIC }, {}],
      { password: "{{secrets.SN_PASSWORD}}" },
      {},
      BASIC_METADATA,
    ],
    [
      "a typed password to an API key",
      [{ Authorization: OLD_BASIC }, {}],
      { authMethod: "api_key", apiKeySecret: "{{secrets.SN_KEY}}" },
      API_KEY_HEADERS,
      { servicenow_auth: "api_key" },
    ],
  ])("W4: %s leaves nothing of the old one", async (_n, saved, credentials, headers, metadata) => {
    wrapper = await openSaved(saved[0] as any, saved[1] as any);
    await setCredentials(wrapper, credentials as Record<string, string>);
    await save(wrapper);
    expect(updated().headers).toEqual({ ...JSON_HEADERS, ...headers });
    expect(updated().metadata).toEqual({ ...SENT_METADATA, ...metadata });
  });

  it.each([
    ["a password ref", {}, BASIC_METADATA, "servicenow-password-input", "{{secrets.SN_PASSWORD}}"],
    [
      "an API key",
      API_KEY_HEADERS,
      { servicenow_auth: "api_key" },
      "servicenow-api-key-input",
      "{{secrets.SN_KEY}}",
    ],
    ["a typed password", { Authorization: OLD_BASIC }, {}, "servicenow-password-input", "hunter2"],
  ])(
    "W5: opens %s as saved and saves it back unchanged",
    async (_n, headers, metadata, id, value) => {
      wrapper = await openSaved(headers as any, metadata as any);
      expect(inputValue(wrapper, id)).toBe(value);
      if (id === "servicenow-password-input")
        expect(inputValue(wrapper, "servicenow-username-input")).toBe("o2-integration");
      expect(headerKeys(wrapper)).not.toContain("x-sn-apikey");
      await save(wrapper);
      expect(updated().headers).toEqual({ ...JSON_HEADERS, ...headers });
      expect(updated().metadata).toEqual({ ...SENT_METADATA, ...metadata });
    },
  );

  it("W3: a hand-added key header without servicenow_auth stays a custom row", async () => {
    wrapper = await openSaved({ Authorization: OLD_BASIC, "x-sn-apikey": "own" }, {});
    expect(headerKeys(wrapper)).toEqual(["Accept", "x-sn-apikey"]);
  });
});
