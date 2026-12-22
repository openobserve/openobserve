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

// Behavior-first spec for the OForm + Zod migration of AddDestination.
// Drives the REAL parent <OForm> (schema-gated custom/pipeline save) + proves
// the apiHeaders field-array delete keeps the RENDERED inputs aligned, and the
// prebuilt coupling (child form @submit → composable save).

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { markFullConfigLoaded } from "@/composables/useFullConfigLoad";
import { mount, flushPromises } from "@vue/test-utils";
import { nextTick } from "vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";

const hoisted = vi.hoisted(() => ({
  mockCreatePrebuilt: vi.fn(),
  mockUpdatePrebuilt: vi.fn(),
  mockTestPrebuilt: vi.fn(),
  mockGeneratePreview: vi.fn(),
  mockTestCustom: vi.fn(),
  mockRenderTemplateBody: vi.fn(),
  mockClearTestResult: vi.fn(),
  mockTrack: vi.fn(),
  mockTestInProgress: false,
  mockLastTestResult: null as null | {
    success: boolean;
    statusCode: number;
  },
}));

const switchRoute = vi.hoisted(() => ({ query: {} as Record<string, string> }));
vi.mock("vue-router", () => ({
  useRouter: () => ({ push: vi.fn(), currentRoute: { value: switchRoute } }),
  useRoute: () => ({ params: {}, query: {} }),
  onBeforeRouteLeave: vi.fn(),
  onBeforeRouteUpdate: vi.fn(),
}));

// Passthrough spy: real toasts still render, and specs can read what was raised.
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, toast: vi.fn((...args: unknown[]) => actual.toast(...args)) };
});

vi.mock("@/services/alert_destination", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      create: vi.fn().mockResolvedValue({ data: { code: 200 } }),
      update: vi.fn().mockResolvedValue({ data: { code: 200 } }),
      test: vi.fn().mockResolvedValue({ data: { code: 200 } }),
    },
  });
});

vi.mock("@/services/users", () => ({
  default: {
    orgUsers: vi.fn(),
    getRoles: vi.fn(),
  },
}));

vi.mock("@/services/reodotdev_analytics", () => ({
  useReo: () => ({ track: hoisted.mockTrack }),
}));

vi.mock("@/composables/usePrebuiltDestinations", async () => {
  const { computed } = await import("vue");
  return {
    usePrebuiltDestinations: () => ({
      availableTypes: computed(() => [{ id: "slack", name: "Slack" }]),
      popularTypes: computed(() => []),
      validateCredentials: vi.fn(),
      testDestination: hoisted.mockTestPrebuilt,
      createDestination: hoisted.mockCreatePrebuilt,
      updateDestination: hoisted.mockUpdatePrebuilt,
      generatePreview: hoisted.mockGeneratePreview,
      testCustomDestination: hoisted.mockTestCustom,
      renderTemplateBody: hoisted.mockRenderTemplateBody,
      clearTestResult: hoisted.mockClearTestResult,
      isTestInProgress: computed(() => hoisted.mockTestInProgress),
      lastTestResult: computed(() => hoisted.mockLastTestResult),
      detectPrebuiltType: vi.fn(),
      getPrebuiltConfig: vi.fn(),
      isPrebuiltType: vi.fn(),
      generateDestinationUrl: vi.fn(),
      generateDestinationHeaders: vi.fn(),
    }),
  };
});

import AddDestination from "@/components/alerts/AddDestination.vue";
import destinationService from "@/services/alert_destination";
import usersService from "@/services/users";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import SecretRefFormInput from "@/components/secrets/SecretRefFormInput.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import config from "@/aws-exports";
import { toast } from "@/lib/feedback/Toast/useToast";

let wrapper: any = null;

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  config.isCloud = "false";
  config.isEnterprise = "false";
  hoisted.mockTestInProgress = false;
  vi.restoreAllMocks();
  vi.mocked(destinationService.getWithRevision).mockReset();
});

function mountComp(props: Record<string, any> = {}) {
  // An edit builds its form from the stored copy, so specs that don't care read back the prop.
  const read = vi.mocked(destinationService.getWithRevision);
  if (props.destination?.name && !read.getMockImplementation())
    read.mockResolvedValue({
      destination: props.destination,
      revision: '"r0"',
    });
  return mount(AddDestination, {
    props: { templates: [], destination: null, isAlerts: true, ...props },
    global: {
      plugins: [i18n, store],
      stubs: {
        PrebuiltDestinationSelector: {
          template: '<div data-test="prebuilt-destination-selector-stub"></div>',
          props: ["modelValue", "searchQuery"],
          emits: ["update:modelValue", "select", "update:searchQuery"],
        },
        DestinationTestResult: {
          name: "DestinationTestResult",
          template: '<div data-test="destination-test-result-stub"></div>',
          props: ["result"],
        },
        AddUser: {
          name: "AddUser",
          props: ["open", "container", "roles", "userRole", "isCloud"],
          emits: ["update:open", "updated"],
          template: '<div data-test="add-user-stub"></div>',
        },
        DestinationPreview: {
          name: "DestinationPreview",
          template: '<div data-test="destination-preview-stub"></div>',
          props: ["modelValue", "type", "templateContent", "recipients", "showBody"],
        },
        AppTabs: {
          template: '<div data-test="app-tabs-stub"></div>',
          props: ["tabs", "activeTab"],
          emits: ["update:activeTab"],
        },
      },
    },
  });
}

// The REAL parent TanStack form (the first OForm — the child prebuilt form is
// only mounted for prebuilt types).
const getForm = (w: any) => w.findComponent({ name: "OForm" }).vm.form;

// Put the parent form into the CUSTOM (alerts) http branch.
async function toCustomHttp(w: any) {
  const form = getForm(w);
  form.setFieldValue("destination_type", "custom");
  form.setFieldValue("type", "http");
  await nextTick();
  return form;
}

beforeEach(() => markFullConfigLoaded("default"));

describe("AddDestination - rendering", () => {
  it("renders the title (create mode)", () => {
    wrapper = mountComp({ destination: null });
    expect(wrapper.find('[data-test="add-destination-title"]').exists()).toBe(true);
  });

  it("renders url/method/cancel in custom mode", async () => {
    wrapper = mountComp();
    await toCustomHttp(wrapper);
    expect(wrapper.find('[data-test="add-destination-url-input"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="add-destination-method-select"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="add-destination-cancel-btn"]').exists()).toBe(true);
  });

  it("labels method and output-format options in uppercase but keeps lowercase values", async () => {
    wrapper = mountComp({ isAlerts: false });
    await toCustomHttp(wrapper);
    const optionsOf = (name: string) =>
      wrapper
        .findAllComponents({ name: "OFormSelect" })
        .find((c: any) => c.props("name") === name)
        .props("options");
    expect(optionsOf("method")).toEqual([
      { label: "GET", value: "get" },
      { label: "POST", value: "post" },
      { label: "PUT", value: "put" },
    ]);
    expect(optionsOf("output_format")).toEqual([
      { label: "JSON", value: "json" },
      { label: "NDJSON", value: "ndjson" },
    ]);
  });

  it("Save button stays enabled (R3 — no :disabled)", async () => {
    wrapper = mountComp();
    await toCustomHttp(wrapper);
    const save = wrapper.find('[data-test="add-destination-submit-btn"]');
    expect(save.attributes("disabled")).toBeUndefined();
  });

  it("clicking cancel emits cancel:hideform", async () => {
    wrapper = mountComp();
    await toCustomHttp(wrapper);
    await wrapper.find('[data-test="add-destination-cancel-btn"]').trigger("click");
    expect(wrapper.emitted("cancel:hideform")).toBeTruthy();
  });
});

describe("AddDestination - custom path schema gating + payload parity", () => {
  beforeEach(() => vi.clearAllMocks());

  it("blocks submit and does NOT call the service when required fields are empty", async () => {
    wrapper = mountComp();
    const form = await toCustomHttp(wrapper);

    await form.handleSubmit();
    await flushPromises();

    expect(form.state.isValid).toBe(false);
    expect(destinationService.create).not.toHaveBeenCalled();
  });

  it("submits an exact custom HTTP (alerts) payload when valid", async () => {
    wrapper = mountComp({ isAlerts: true });
    const form = await toCustomHttp(wrapper);
    form.setFieldValue("name", "dest1");
    form.setFieldValue("url", "https://example.com/webhook");
    form.setFieldValue("method", "post");
    form.setFieldValue("template", "tmpl1");
    form.setFieldValue("apiHeaders", [{ key: "H1", value: "V1" }]);
    await nextTick();

    await form.handleSubmit();
    await flushPromises();

    expect(form.state.isValid).toBe(true);
    expect(destinationService.create).toHaveBeenCalledTimes(1);
    expect(destinationService.create).toHaveBeenCalledWith({
      org_identifier: "default",
      destination_name: "dest1",
      data: {
        url: "https://example.com/webhook",
        method: "post",
        skip_tls_verify: false,
        template: "tmpl1",
        headers: { H1: "V1" },
        name: "dest1",
        metadata: {},
      },
    });
  });

  it("shows the payload format select on a generic webhook and saves it as metadata", async () => {
    wrapper = mountComp({ isAlerts: true });
    const form = await toCustomHttp(wrapper);
    expect(wrapper.find('[data-test="add-destination-payload-format"]').exists()).toBe(true);
    form.setFieldValue("name", "dest1");
    form.setFieldValue("url", "https://example.com/webhook");
    form.setFieldValue("template", "tmpl1");
    form.setFieldValue("payload_format", "legacy");
    await nextTick();

    await form.handleSubmit();
    await flushPromises();

    expect((destinationService.create as any).mock.calls[0][0].data.metadata).toEqual({
      payload_format: "legacy",
    });
  });

  it("hides the payload format select on email and Slack destinations", async () => {
    wrapper = mountComp({ isAlerts: true });
    const form = await toCustomHttp(wrapper);
    form.setFieldValue("type", "email");
    await nextTick();
    expect(wrapper.find('[data-test="add-destination-payload-format"]').exists()).toBe(false);
    form.setFieldValue("type", "http");
    form.setFieldValue("destination_type", "slack");
    await nextTick();
    expect(wrapper.find('[data-test="add-destination-payload-format"]').exists()).toBe(false);
  });

  it("an edit reads the stored payload format and automatic removes only that key", async () => {
    wrapper = mountComp({
      isAlerts: true,
      destination: {
        name: "hook",
        url: "https://example.com/webhook",
        method: "post",
        type: "http",
        template: "tmpl1",
        metadata: { payload_format: "rendered", team: "ops" },
      },
    });
    await flushPromises();
    const form = getForm(wrapper);
    expect(form.state.values.payload_format).toBe("rendered");

    form.setFieldValue("payload_format", "auto");
    await nextTick();
    await form.handleSubmit();
    await flushPromises();

    expect((destinationService.update as any).mock.calls[0][0].data.metadata).toEqual({
      team: "ops",
    });
  });

  it("preserves unmanaged metadata on custom webhook edit", async () => {
    wrapper = mountComp({
      isAlerts: true,
      destination: {
        name: "hook",
        url: "https://example.com/webhook",
        method: "post",
        type: "http",
        template: "tmpl1",
        metadata: {
          payload_format: "rendered",
          render_format: "teams_adaptivecard",
          team: "ops",
          redacted: "",
        },
      },
    });
    await flushPromises();
    const form = getForm(wrapper);

    form.setFieldValue("payload_format", "legacy");
    await nextTick();
    await form.handleSubmit();
    await flushPromises();

    expect((destinationService.update as any).mock.calls[0][0].data.metadata).toEqual({
      render_format: "teams_adaptivecard",
      team: "ops",
      payload_format: "legacy",
    });
  });

  it("preserves saved metadata when editing a non-webhook custom destination", async () => {
    wrapper = mountComp({
      isAlerts: true,
      destination: {
        name: "ops-mail",
        type: "email",
        emails: ["ops@acme.co"],
        template: "tmpl1",
        metadata: {
          render_format: "teams_adaptivecard",
          payload_format: "rendered",
        },
      },
    });
    await flushPromises();
    const form = getForm(wrapper);

    await form.handleSubmit();
    await flushPromises();

    expect((destinationService.update as any).mock.calls[0][0].data.metadata).toEqual({
      render_format: "teams_adaptivecard",
      payload_format: "rendered",
    });
  });

  it("email branch: no recipients blocked; picked users → array payload with type=email", async () => {
    // Recipients are org users chosen from a list, so the only invalid state is
    // an empty selection — there is no free text left to mistype.
    wrapper = mountComp({ isAlerts: true });
    const form = getForm(wrapper);
    form.setFieldValue("destination_type", "custom");
    form.setFieldValue("type", "email");
    form.setFieldValue("name", "dest-email");
    form.setFieldValue("template", "tmpl1");
    form.setFieldValue("emails", []);
    await nextTick();

    await form.handleSubmit();
    await flushPromises();
    expect(form.state.isValid).toBe(false);
    expect(destinationService.create).not.toHaveBeenCalled();

    form.setFieldValue("emails", ["a@b.com", "c@d.com"]);
    await nextTick();
    await form.handleSubmit();
    await flushPromises();

    expect(form.state.isValid).toBe(true);
    const payload = (destinationService.create as any).mock.calls[0][0].data;
    expect(payload.type).toBe("email");
    expect(payload.emails).toEqual(["a@b.com", "c@d.com"]);
    expect(payload.name).toBe("dest-email");
  });

  it("template is required for custom alert destinations", async () => {
    wrapper = mountComp({ isAlerts: true });
    const form = await toCustomHttp(wrapper);
    form.setFieldValue("name", "dest1");
    form.setFieldValue("url", "https://example.com");
    form.setFieldValue("method", "post");
    // template left empty
    await nextTick();

    await form.handleSubmit();
    await flushPromises();

    expect(form.state.isValid).toBe(false);
    expect(destinationService.create).not.toHaveBeenCalled();
  });

  it("rejects a name with invalid resource characters", async () => {
    wrapper = mountComp({ isAlerts: true });
    const form = await toCustomHttp(wrapper);
    form.setFieldValue("name", "bad name?");
    form.setFieldValue("url", "https://example.com");
    form.setFieldValue("method", "post");
    form.setFieldValue("template", "tmpl1");
    await nextTick();

    await form.handleSubmit();
    await flushPromises();

    expect(form.state.isValid).toBe(false);
    expect(destinationService.create).not.toHaveBeenCalled();
  });
});

describe("AddDestination - refused save", () => {
  beforeEach(() => vi.clearAllMocks());

  describe.each([
    ["forbidden", { status: 403 }, ["loading"]],
    [
      "outage",
      { status: 503, data: { error_code: "authz_unavailable", message: "down" } },
      ["loading"],
    ],
    ["ordinary failure", { status: 503, data: { message: "busy" } }, ["loading", "error"]],
  ])("destination save %s", (_, response, variants) => {
    it.each([
      ["create", undefined],
      [
        "update",
        { name: "dest1", url: "https://example.com/webhook", method: "post", type: "http" },
      ],
    ])("closes its loading toast when %s fails", async (op, destination) => {
      const dismissLoading = Object.assign(vi.fn(), { id: "saving" });
      vi.mocked(toast).mockReturnValueOnce(dismissLoading);
      const service = destinationService as unknown as Record<string, ReturnType<typeof vi.fn>>;
      service[op].mockRejectedValueOnce({ response });
      wrapper = mountComp({ isAlerts: true, ...(destination ? { destination } : {}) });
      await flushPromises();
      const form = destination ? getForm(wrapper) : await toCustomHttp(wrapper);
      form.setFieldValue("name", "dest1");
      form.setFieldValue("url", "https://example.com/webhook");
      form.setFieldValue("method", "post");
      form.setFieldValue("template", "tmpl1");
      await nextTick();

      await form.handleSubmit();
      await flushPromises();

      expect(service[op]).toHaveBeenCalledTimes(1);
      expect(dismissLoading).toHaveBeenCalledTimes(1);
      expect(vi.mocked(toast).mock.calls.map((c) => c[0].variant)).toEqual(variants);
    });
  });
});

describe("AddDestination - stored copy and ETag", () => {
  const saved = {
    name: "hook",
    url: "https://example.com/webhook",
    method: "post",
    type: "http",
    template: "tmpl1",
    headers: { Authorization: "Bearer plain-token" },
  };
  const service = () => destinationService as unknown as Record<string, ReturnType<typeof vi.fn>>;
  const sentRevision = () => service().update.mock.calls.at(-1)?.[0]?.revision;
  const staleCopy = "Not saved: changed by someone else. Reloaded; redo your changes.";

  beforeEach(() => vi.clearAllMocks());

  it("shows no form and no Save until the stored copy loads", async () => {
    let answer!: (v: { destination: unknown; revision: string }) => void;
    vi.spyOn(destinationService, "getWithRevision").mockReturnValue(
      new Promise((resolve) => (answer = resolve)) as never,
    );
    wrapper = mountComp({ isAlerts: true, destination: saved });
    await flushPromises();
    expect(wrapper.find('[data-test="add-destination-saved-loading"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="add-destination-submit-btn"]').exists()).toBe(false);

    answer({ destination: saved, revision: '"r1"' });
    await flushPromises();
    expect(wrapper.find('[data-test="add-destination-saved-loading"]').exists()).toBe(false);
    const save = wrapper.find('[data-test="add-destination-submit-btn"]');
    expect(save.exists()).toBe(true);
    expect(save.attributes("disabled")).toBeUndefined();
  });

  it("offers no Save to a caller the server sent no ETag, since only a writer gets one", async () => {
    vi.spyOn(destinationService, "getWithRevision").mockResolvedValue({
      destination: saved,
      revision: "",
    });
    wrapper = mountComp({ isAlerts: true, destination: saved });
    await flushPromises();
    const save = wrapper.find('[data-test="add-destination-submit-btn"]');
    expect(save.attributes("aria-disabled")).toBe("true");
    await save.trigger("click");
    await flushPromises();
    expect(service().update).not.toHaveBeenCalled();
  });

  it("reads no stored copy for a Slack app destination, which its own form edits", async () => {
    const read = vi.mocked(destinationService.getWithRevision);
    wrapper = mountComp({
      isAlerts: true,
      destination: { name: "ops_app", type: "slack_app", template: "" },
    });
    await flushPromises();
    expect(read).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="add-destination-saved-loading"]').exists()).toBe(false);
  });

  it("says so and shows no form when the stored copy can't be read", async () => {
    vi.spyOn(destinationService, "getWithRevision").mockRejectedValue(new Error("down"));
    wrapper = mountComp({ isAlerts: true, destination: saved });
    await flushPromises();
    expect(wrapper.find('[data-test="add-destination-saved-loading"]').text()).toBe(
      "Couldn't read the saved destination.",
    );
    expect(wrapper.find('[data-test="add-destination-submit-btn"]').exists()).toBe(false);
  });

  it("builds the form and its metadata from the stored copy, not the list copy", async () => {
    const stored = {
      ...saved,
      headers: { Authorization: "Bearer {{secrets.HOOK_TOKEN}}" },
      metadata: { team: "ops" },
    };
    vi.spyOn(destinationService, "getWithRevision").mockResolvedValue({
      destination: stored,
      revision: '"r2"',
    });
    wrapper = mountComp({ isAlerts: true, destination: { ...saved, metadata: { team: "old" } } });
    await flushPromises();

    await getForm(wrapper).handleSubmit();
    await flushPromises();
    const sent = service().update.mock.calls.at(-1)?.[0];
    expect(sent?.revision).toBe('"r2"');
    expect(sent?.data.headers).toEqual(stored.headers);
    expect(sent?.data.metadata).toEqual({ team: "ops" });
  });

  it("sends the ETag it loaded as If-Match, not a newer one a refetch reads", async () => {
    vi.spyOn(destinationService, "getWithRevision")
      .mockResolvedValueOnce({ destination: saved, revision: '"r1"' })
      .mockResolvedValue({ destination: saved, revision: '"r2"' });
    wrapper = mountComp({ isAlerts: true, destination: saved });
    await flushPromises();
    await (wrapper.vm as any).$.setupState.savedRead.refetch();
    await flushPromises();

    await getForm(wrapper).handleSubmit();
    await flushPromises();
    expect(service().update).toHaveBeenCalledTimes(1);
    expect(sentRevision()).toBe('"r1"');
  });

  it("sends an ETag on a pipeline destination edit too", async () => {
    vi.spyOn(destinationService, "getWithRevision").mockResolvedValue({
      destination: { ...saved, output_format: "json" },
      revision: '"p1"',
    });
    wrapper = mountComp({ isAlerts: false, destination: { ...saved, output_format: "json" } });
    await flushPromises();
    await getForm(wrapper).handleSubmit();
    await flushPromises();
    expect(sentRevision()).toBe('"p1"');
  });

  it("on a 412 says the destination changed and reloads the stored copy and its ETag", async () => {
    const changed = { ...saved, headers: { Authorization: "Bearer {{secrets.HOOK_TOKEN}}" } };
    vi.spyOn(destinationService, "getWithRevision")
      .mockResolvedValueOnce({ destination: saved, revision: '"r1"' })
      .mockResolvedValue({ destination: changed, revision: '"r2"' });
    service().update.mockRejectedValueOnce({
      response: { status: 412, data: { code: 412, message: "changed" } },
    });
    wrapper = mountComp({ isAlerts: true, destination: saved });
    await flushPromises();
    const form = getForm(wrapper);
    form.setFieldValue("method", "put");

    await form.handleSubmit();
    await flushPromises();
    expect(sentRevision()).toBe('"r1"');
    expect(vi.mocked(toast).mock.calls.map((c) => c[0].message)).toContain(staleCopy);
    expect(form.state.values.method).toBe("post");
    expect(form.state.values.apiHeaders).toEqual([
      { key: "Authorization", value: "Bearer {{secrets.HOOK_TOKEN}}" },
    ]);

    await form.handleSubmit();
    await flushPromises();
    expect(sentRevision()).toBe('"r2"');
  });

  it("reloads after a 412 on a prebuilt save as well", async () => {
    vi.spyOn(destinationService, "getWithRevision").mockResolvedValue({
      destination: saved,
      revision: '"r1"',
    });
    hoisted.mockUpdatePrebuilt.mockRejectedValueOnce({ response: { status: 412 } });
    wrapper = mountComp({ isAlerts: true, destination: saved });
    await flushPromises();
    await (wrapper.vm as any).$.setupState.handlePrebuiltSave({
      ...getForm(wrapper).state.values,
      destination_type: "slack",
    });
    await flushPromises();
    expect(hoisted.mockUpdatePrebuilt.mock.calls.at(-1)?.[8]).toBe('"r1"');
    expect(vi.mocked(toast).mock.calls.map((c) => c[0].message)).toContain(staleCopy);
    expect(destinationService.getWithRevision).toHaveBeenCalledTimes(2);
  });

  it("shows the use-denied copy when a save is refused for a referenced secret", async () => {
    vi.spyOn(destinationService, "getWithRevision").mockResolvedValue({
      destination: saved,
      revision: "",
    });
    service().update.mockRejectedValueOnce({
      response: { status: 403, data: { code: 403, secret_error: "use_denied" } },
    });
    wrapper = mountComp({ isAlerts: true, destination: saved });
    await flushPromises();
    await getForm(wrapper).handleSubmit();
    await flushPromises();
    expect(vi.mocked(toast).mock.calls.map((c) => c[0].message)).toContain(
      "You don't have permission to use a referenced secret. Ask an admin for access.",
    );
  });
});

describe("AddDestination - pipeline (!isAlerts) branch", () => {
  beforeEach(() => vi.clearAllMocks());

  it("requires output_format and ships it (with empty template) in the payload", async () => {
    wrapper = mountComp({ isAlerts: false });
    const form = getForm(wrapper);
    // pipeline default type is http; destination_type stays "".
    form.setFieldValue("name", "pipe-dest");
    form.setFieldValue("url", "https://pipe.example.com");
    form.setFieldValue("method", "post");
    form.setFieldValue("output_format", "");
    await nextTick();

    await form.handleSubmit();
    await flushPromises();
    expect(form.state.isValid).toBe(false);
    expect(destinationService.create).not.toHaveBeenCalled();

    form.setFieldValue("output_format", "ndjson");
    await nextTick();
    await form.handleSubmit();
    await flushPromises();

    expect(form.state.isValid).toBe(true);
    const payload = (destinationService.create as any).mock.calls[0][0].data;
    expect(payload.output_format).toBe("ndjson");
    expect(payload.template).toBe("");
    expect(payload.name).toBe("pipe-dest");
    expect(payload.url).toBe("https://pipe.example.com");
  });

  it("edit keeps a saved Authorization header in the rows and in the saved payload", async () => {
    const headers = { Authorization: "Bearer x", "X-A": "1" };
    wrapper = mountComp({
      isAlerts: false,
      destination: {
        name: "pipe-dest",
        url: "https://pipe.example.com",
        method: "post",
        type: "http",
        output_format: "json",
        headers,
      },
    });
    await flushPromises();
    const form = getForm(wrapper);

    expect(form.state.values.apiHeaders).toEqual([
      { key: "Authorization", value: "Bearer x" },
      { key: "X-A", value: "1" },
    ]);

    await form.handleSubmit();
    await flushPromises();
    expect((destinationService.update as any).mock.calls[0][0].data.headers).toEqual(headers);
  });
});

describe("AddDestination - apiHeaders field array (Rule ①)", () => {
  it("deleting a NON-last row keeps the RENDERED inputs aligned (index :key)", async () => {
    wrapper = mountComp({ isAlerts: true });
    const form = await toCustomHttp(wrapper);
    form.setFieldValue("apiHeaders", [
      { key: "ka", value: "va" },
      { key: "kb", value: "vb" },
      { key: "kc", value: "vc" },
    ]);
    await nextTick();

    // Delete the MIDDLE row (index 1 → key "kb").
    await wrapper.find('[data-test="add-destination-header-kb-delete-btn"]').trigger("click");
    await nextTick();

    // Read the RENDERED key inputs (OFormInput → OInput model-value), not the
    // form.state.values — a stable-id :key bug leaves the data correct but the
    // inputs shifted/blank.
    const renderedKeys = wrapper
      .findAllComponents(OFormInput)
      .filter((c: any) => /^apiHeaders\[\d+\]\.key$/.test(String(c.props("name"))))
      .map((c: any) => c.findComponent(OInput).props("modelValue"));
    // Alert header values are ref-aware inputs; pipeline ones stay plain.
    const renderedValues = [
      ...wrapper.findAllComponents(OFormInput),
      ...wrapper.findAllComponents(SecretRefFormInput),
    ]
      .filter((c: any) => /^apiHeaders\[\d+\]\.value$/.test(String(c.props("name"))))
      .map((c: any) => c.findComponent(OInput).props("modelValue"));

    expect(renderedKeys).toEqual(["ka", "kc"]);
    expect(renderedValues).toEqual(["va", "vc"]);
  });

  it("deleting the only row backfills a blank row", async () => {
    wrapper = mountComp({ isAlerts: true });
    const form = await toCustomHttp(wrapper);
    form.setFieldValue("apiHeaders", [{ key: "only", value: "v" }]);
    await nextTick();

    await wrapper.find('[data-test="add-destination-header-only-delete-btn"]').trigger("click");
    await nextTick();

    const rows = form.getFieldValue("apiHeaders");
    expect(rows).toEqual([{ key: "", value: "" }]);
  });
});

describe("AddDestination - custom Web Hook preview and test", () => {
  const TEMPLATE = { name: "tmpl1", type: "http" as const, body: '{"alert": "{alert_name}"}' };
  const PREVIEW_BTN = '[data-test="destination-preview-button"]';
  const TEST_BTN = '[data-test="destination-test-button"]';

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.mockLastTestResult = null;
    hoisted.mockTestCustom.mockResolvedValue({ success: true, statusCode: 200 });
    hoisted.mockRenderTemplateBody.mockResolvedValue('{"alert": "Test Alert"}');
  });

  it("shows Preview and Test on the Web Hook tab", async () => {
    wrapper = mountComp({ templates: [TEMPLATE] });
    await toCustomHttp(wrapper);

    expect(wrapper.find(PREVIEW_BTN).exists()).toBe(true);
    expect(wrapper.find(TEST_BTN).exists()).toBe(true);
  });

  it("hides Preview and Test on the custom Email tab", async () => {
    wrapper = mountComp({ templates: [TEMPLATE] });
    const form = getForm(wrapper);
    form.setFieldValue("destination_type", "custom");
    form.setFieldValue("type", "email");
    await nextTick();

    expect(wrapper.find(PREVIEW_BTN).exists()).toBe(false);
    expect(wrapper.find(TEST_BTN).exists()).toBe(false);
  });

  it("hides Preview and Test for pipeline destinations", async () => {
    wrapper = mountComp({ isAlerts: false, templates: [TEMPLATE] });
    // Same discriminators as the alerts Web Hook tab: only isAlerts differs.
    await toCustomHttp(wrapper);

    expect(wrapper.find(PREVIEW_BTN).exists()).toBe(false);
    expect(wrapper.find(TEST_BTN).exists()).toBe(false);
  });

  it("Test sends the form url, method, headers, TLS flag and the selected template", async () => {
    wrapper = mountComp({ templates: [TEMPLATE] });
    const form = await toCustomHttp(wrapper);
    form.setFieldValue("url", "https://hooks.example.com/in");
    form.setFieldValue("method", "put");
    form.setFieldValue("template", "tmpl1");
    form.setFieldValue("skip_tls_verify", true);
    form.setFieldValue("apiHeaders", [
      { key: "X-Token", value: "abc" },
      { key: "X-Empty", value: "" },
    ]);
    await nextTick();

    await wrapper.find(TEST_BTN).trigger("click");
    await flushPromises();

    expect(hoisted.mockTestCustom).toHaveBeenCalledWith({
      url: "https://hooks.example.com/in",
      method: "put",
      headers: { "X-Token": "abc" },
      skipTlsVerify: true,
      template: "tmpl1",
    });
    expect(hoisted.mockTestPrebuilt).not.toHaveBeenCalled();
  });

  it("Preview without a template asks for one and does not open the preview", async () => {
    wrapper = mountComp({ templates: [TEMPLATE] });
    await toCustomHttp(wrapper);

    await wrapper.find(PREVIEW_BTN).trigger("click");
    await flushPromises();

    expect(toast).toHaveBeenCalledWith({ variant: "error", message: "Template is required!" });
    expect(hoisted.mockRenderTemplateBody).not.toHaveBeenCalled();
    expect(wrapper.findComponent({ name: "DestinationPreview" }).props("modelValue")).toBe(false);
  });

  it("Preview renders the selected template into the preview modal", async () => {
    wrapper = mountComp({ templates: [TEMPLATE] });
    const form = await toCustomHttp(wrapper);
    form.setFieldValue("template", "tmpl1");
    await nextTick();

    await wrapper.find(PREVIEW_BTN).trigger("click");
    await flushPromises();

    expect(hoisted.mockRenderTemplateBody).toHaveBeenCalledWith("tmpl1");
    expect(hoisted.mockGeneratePreview).not.toHaveBeenCalled();
    const preview = wrapper.findComponent({ name: "DestinationPreview" });
    expect(preview.props("modelValue")).toBe(true);
    expect(preview.props("templateContent")).toBe('{"alert": "Test Alert"}');
  });

  it("shows the test result under the Web Hook settings", async () => {
    hoisted.mockLastTestResult = { success: true, statusCode: 200 };
    wrapper = mountComp({ templates: [TEMPLATE] });
    await toCustomHttp(wrapper);

    const result = wrapper.findComponent({ name: "DestinationTestResult" });
    expect(result.attributes("data-test")).toBe("custom-test-result");
  });

  it("clears a stale test result when the url, template or headers change", async () => {
    hoisted.mockLastTestResult = { success: true, statusCode: 200 };
    wrapper = mountComp({ templates: [TEMPLATE] });
    const form = await toCustomHttp(wrapper);

    hoisted.mockClearTestResult.mockClear();
    form.setFieldValue("url", "https://hooks.example.com/other");
    await nextTick();
    form.setFieldValue("template", "tmpl1");
    await nextTick();
    form.setFieldValue("apiHeaders", [{ key: "X-Token", value: "abc" }]);
    await nextTick();

    expect(hoisted.mockClearTestResult).toHaveBeenCalledTimes(3);
  });

  it("discards an in-flight test when a field changes", async () => {
    hoisted.mockTestInProgress = true;
    wrapper = mountComp({ templates: [TEMPLATE] });
    const form = await toCustomHttp(wrapper);

    hoisted.mockClearTestResult.mockClear();
    form.setFieldValue("url", "https://hooks.example.com/other");
    await nextTick();

    expect(hoisted.mockClearTestResult).toHaveBeenCalledTimes(1);
  });

  it("Preview of a template that cannot be fetched shows the preview error", async () => {
    hoisted.mockRenderTemplateBody.mockRejectedValue(
      new Error("Request failed with status code 404"),
    );
    wrapper = mountComp({ templates: [] });
    const form = await toCustomHttp(wrapper);
    form.setFieldValue("template", "tmpl-deleted");
    await nextTick();

    await wrapper.find(PREVIEW_BTN).trigger("click");
    await flushPromises();

    expect(hoisted.mockRenderTemplateBody).toHaveBeenCalledWith("tmpl-deleted");
    expect(toast).toHaveBeenCalledWith({
      variant: "error",
      message: "Failed to generate preview",
    });
    expect(wrapper.findComponent({ name: "DestinationPreview" }).props("modelValue")).toBe(false);
  });

  it("edit keeps a saved Authorization header and sends it on Test and Save", async () => {
    const headers = { Authorization: "Bearer x", "X-A": "1" };
    wrapper = mountComp({
      templates: [TEMPLATE],
      destination: {
        name: "hook",
        url: "https://hooks.example.com/in",
        method: "post",
        type: "http",
        template: "tmpl1",
        skip_tls_verify: false,
        headers,
      },
    });
    await flushPromises();
    const form = getForm(wrapper);

    expect(form.state.values.apiHeaders).toEqual([
      { key: "Authorization", value: "Bearer x" },
      { key: "X-A", value: "1" },
    ]);

    await wrapper.find(TEST_BTN).trigger("click");
    await flushPromises();
    expect(hoisted.mockTestCustom).toHaveBeenCalledWith(expect.objectContaining({ headers }));

    await form.handleSubmit();
    await flushPromises();
    expect((destinationService.update as any).mock.calls[0][0].data.headers).toEqual(headers);
  });
});

// Prebuilt destinations now live in the SAME single <OForm> (no nested child
// form): the credential inputs are `credentials.*` fields on the parent form, the
// parent schema validates them, and Enter/Save submit the ONE form. These tests
// drive that end-to-end path (the previously-untested submit wiring).
describe("AddDestination - prebuilt (single form, no nested <form>)", () => {
  const VALID_SLACK = "https://hooks.slack.com/services/T000/B000/xxxxxxxx";

  beforeEach(() => {
    vi.clearAllMocks();
    config.isCloud = "true";
    hoisted.mockCreatePrebuilt.mockResolvedValue(undefined);
    hoisted.mockUpdatePrebuilt.mockResolvedValue(undefined);
  });

  // Put the ONE form into a prebuilt (slack) branch with valid credentials.
  async function toValidSlack(w: any, name = "my-slack") {
    const form = getForm(w);
    form.setFieldValue("destination_type", "slack");
    form.setFieldValue("type", "http");
    form.setFieldValue("name", name);
    form.setFieldValue("skip_tls_verify", true);
    form.setFieldValue("slack_setup_method", "oauth");
    form.setFieldValue("credentials", { webhookUrl: VALID_SLACK, channel: "alerts" });
    form.setFieldValue("slack_team_id", "T000");
    form.setFieldValue("slack_team_name", "Acme");
    form.setFieldValue("slack_channel_id", "B000");
    await nextTick();
    return form;
  }

  it("renders the credential fields inside the ONE form (no nested form)", async () => {
    wrapper = mountComp({ isAlerts: true });
    const form = getForm(wrapper);
    form.setFieldValue("destination_type", "slack");
    form.setFieldValue("slack_setup_method", "webhook");
    form.setFieldValue("credentials", { webhookUrl: "", channel: "" });
    await nextTick();
    expect(wrapper.find('[data-test="slack-destination-setup"]').exists()).toBe(true);
    // The credential input renders (it injected the parent form context).
    expect(wrapper.find('[data-test="slack-webhook-url-input"]').exists()).toBe(true);
    // Exactly ONE <form> element — the nested prebuilt form is gone.
    expect(wrapper.findAll("form").length).toBe(1);
  });

  it("Save targets the ONE parent form for prebuilt types too", async () => {
    wrapper = mountComp({ isAlerts: true });
    const form = getForm(wrapper);
    form.setFieldValue("destination_type", "slack");
    form.setFieldValue("slack_setup_method", "webhook");
    await nextTick();
    const save = wrapper.find('[data-test="add-destination-submit-btn"]');
    expect(save.attributes("form")).toBe("add-destination-form");
  });

  it("blocks the save when a required credential is empty (schema gates it)", async () => {
    wrapper = mountComp({ isAlerts: true });
    const form = getForm(wrapper);
    form.setFieldValue("destination_type", "slack");
    form.setFieldValue("name", "my-slack");
    form.setFieldValue("slack_setup_method", "oauth");
    form.setFieldValue("credentials", { webhookUrl: "", channel: "" });
    await nextTick();

    await form.handleSubmit();
    await flushPromises();

    expect(form.state.isValid).toBe(false);
    expect(hoisted.mockCreatePrebuilt).not.toHaveBeenCalled();
  });

  it("saves via createDestination when credentials + name are valid", async () => {
    wrapper = mountComp({ isAlerts: true });
    const form = await toValidSlack(wrapper);

    await form.handleSubmit();
    await flushPromises();

    expect(form.state.isValid).toBe(true);
    expect(hoisted.mockCreatePrebuilt).toHaveBeenCalledTimes(1);
    expect(hoisted.mockCreatePrebuilt).toHaveBeenCalledWith(
      "slack",
      "my-slack",
      { webhookUrl: VALID_SLACK, channel: "alerts" },
      {},
      true,
      undefined,
      {
        setup_method: "oauth",
        slack_team_id: "T000",
        slack_team_name: "Acme",
        slack_channel_id: "B000",
      },
    );
    expect(wrapper.emitted("get:destinations")).toBeTruthy();
    expect(wrapper.emitted("cancel:hideform")).toBeTruthy();
  });

  it("EDIT mode: prefills credentials from a saved prebuilt destination and updates it", async () => {
    const existingSlack: any = {
      name: "old-slack",
      url: VALID_SLACK,
      type: "http",
      method: "post",
      destination_type_name: "slack",
      template: "prebuilt_slack",
      skip_tls_verify: false,
      headers: {},
      // credential_* metadata and the url refill the form.
      metadata: {
        prebuilt_type: "slack",
        credential_channel: "#ops",
        setup_method: "oauth",
        slack_team_id: "T000",
        slack_team_name: "Acme",
        slack_channel_id: "B000",
      },
    };
    wrapper = mountComp({ isAlerts: true, destination: existingSlack });
    await flushPromises();
    const form = getForm(wrapper);

    // Prefill landed in the ONE form's credentials sub-object.
    expect(form.state.values.destination_type).toBe("slack");
    expect(form.state.values.credentials.webhookUrl).toBe(VALID_SLACK);
    expect(form.state.values.credentials.channel).toBe("#ops");
    expect(wrapper.find('[data-test="slack-destination-setup"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="slack-webhook-url-input"] input').attributes("type")).toBe(
      "password",
    );

    await form.handleSubmit();
    await flushPromises();

    expect(form.state.isValid).toBe(true);
    expect(hoisted.mockUpdatePrebuilt).toHaveBeenCalledTimes(1);
    expect(hoisted.mockUpdatePrebuilt).toHaveBeenCalledWith(
      "slack",
      "old-slack", // original name
      "old-slack", // (possibly new) name
      { webhookUrl: VALID_SLACK, channel: "#ops" },
      {},
      false,
      "prebuilt_slack",
      {
        setup_method: "oauth",
        slack_team_id: "T000",
        slack_team_name: "Acme",
        slack_channel_id: "B000",
      },
      '"r0"', // the ETag the stored copy was read with
      {
        prebuilt_type: "slack",
        credential_channel: "#ops",
        setup_method: "oauth",
        slack_team_id: "T000",
        slack_team_name: "Acme",
        slack_channel_id: "B000",
      },
    );
    expect(hoisted.mockCreatePrebuilt).not.toHaveBeenCalled();
  });

  it("preview: a picked prebuilt_default renders its own body, the channel default keeps the mockup", async () => {
    hoisted.mockRenderTemplateBody.mockResolvedValue('{"text": "unified"}');
    hoisted.mockGeneratePreview.mockResolvedValue("channel body");
    wrapper = mountComp({ isAlerts: true });
    const form = await toValidSlack(wrapper);
    const previewBtn = '[data-test="destination-preview-button"]';
    const preview = wrapper.findComponent({ name: "DestinationPreview" });

    form.setFieldValue("template", "prebuilt_default");
    await nextTick();
    await wrapper.find(previewBtn).trigger("click");
    await flushPromises();

    expect(hoisted.mockRenderTemplateBody).toHaveBeenCalledWith("prebuilt_default", {
      type: "slack",
      credentials: { webhookUrl: VALID_SLACK, channel: "alerts" },
    });
    expect(hoisted.mockGeneratePreview).not.toHaveBeenCalled();
    expect(preview.props("templateContent")).toBe('{"text": "unified"}');
    expect(preview.props("showBody")).toBe(true);

    vi.clearAllMocks();
    hoisted.mockGeneratePreview.mockResolvedValue("channel body");
    form.setFieldValue("template", "prebuilt_slack");
    await nextTick();
    await wrapper.find(previewBtn).trigger("click");
    await flushPromises();

    expect(hoisted.mockGeneratePreview).toHaveBeenCalledTimes(1);
    expect(hoisted.mockRenderTemplateBody).not.toHaveBeenCalled();
    expect(preview.props("showBody")).toBe(false);
  });

  it("test: a picked prebuilt_default goes to testDestination, the channel default does not", async () => {
    hoisted.mockTestPrebuilt.mockResolvedValue({ success: true });
    wrapper = mountComp({ isAlerts: true });
    const form = await toValidSlack(wrapper);
    const testBtn = '[data-test="destination-test-button"]';
    const credentials = { webhookUrl: VALID_SLACK, channel: "alerts" };

    form.setFieldValue("template", "prebuilt_default");
    await nextTick();
    await wrapper.find(testBtn).trigger("click");
    await flushPromises();
    expect(hoisted.mockTestPrebuilt).toHaveBeenLastCalledWith(
      "slack",
      credentials,
      "prebuilt_default",
    );

    form.setFieldValue("template", "prebuilt_slack");
    await nextTick();
    await wrapper.find(testBtn).trigger("click");
    await flushPromises();
    expect(hoisted.mockTestPrebuilt).toHaveBeenLastCalledWith("slack", credentials, undefined);
  });

  it("create: sends a picked prebuilt_default as the template override", async () => {
    wrapper = mountComp({ isAlerts: true });
    const form = await toValidSlack(wrapper);
    form.setFieldValue("template", "prebuilt_default");

    await form.handleSubmit();
    await flushPromises();

    expect(hoisted.mockCreatePrebuilt).toHaveBeenCalledTimes(1);
    expect(hoisted.mockCreatePrebuilt.mock.calls[0][5]).toBe("prebuilt_default");
  });

  it("EDIT mode: a saved prebuilt_default survives the update", async () => {
    wrapper = mountComp({
      isAlerts: true,
      destination: {
        name: "old-slack",
        url: VALID_SLACK,
        type: "http",
        method: "post",
        destination_type_name: "slack",
        template: "prebuilt_default",
        skip_tls_verify: false,
        headers: {},
        metadata: { prebuilt_type: "slack", credential_channel: "#ops" },
      } as any,
    });
    await flushPromises();
    const form = getForm(wrapper);

    await form.handleSubmit();
    await flushPromises();

    expect(hoisted.mockUpdatePrebuilt).toHaveBeenCalledTimes(1);
    expect(hoisted.mockUpdatePrebuilt.mock.calls[0][6]).toBe("prebuilt_default");
  });

  it("EDIT mode: passes the saved metadata to the prebuilt update", async () => {
    wrapper = mountComp({
      isAlerts: true,
      destination: {
        name: "old-slack",
        url: VALID_SLACK,
        type: "http",
        method: "post",
        destination_type_name: "slack",
        template: "prebuilt_slack",
        skip_tls_verify: false,
        headers: {},
        metadata: {
          prebuilt_type: "slack",
          credential_channel: "#ops",
          render_format: "slack",
        },
      } as any,
    });
    await flushPromises();
    const form = getForm(wrapper);

    await form.handleSubmit();
    await flushPromises();

    expect(hoisted.mockUpdatePrebuilt).toHaveBeenCalledTimes(1);
    expect(hoisted.mockUpdatePrebuilt.mock.calls[0][9]).toEqual({
      prebuilt_type: "slack",
      credential_channel: "#ops",
      render_format: "slack",
    });
  });

  it("email: prebuilt_default survives create, and a saved one reopens as custom and keeps it", async () => {
    wrapper = mountComp({ isAlerts: true });
    let form = getForm(wrapper);
    form.setFieldValue("destination_type", "email");
    form.setFieldValue("type", "email");
    form.setFieldValue("name", "ops-mail");
    form.setFieldValue("credentials", { recipients: ["ops@acme.co"] });
    form.setFieldValue("template", "prebuilt_default");
    await flushPromises();

    await form.handleSubmit();
    await flushPromises();

    expect(hoisted.mockCreatePrebuilt).toHaveBeenCalledTimes(1);
    expect(hoisted.mockCreatePrebuilt.mock.calls[0][0]).toBe("email");
    expect(hoisted.mockCreatePrebuilt.mock.calls[0][5]).toBe("prebuilt_default");
    wrapper.unmount();

    wrapper = mountComp({
      isAlerts: true,
      templates: [
        { name: "prebuilt_default", type: "http", kind: "content", isPrebuilt: true, body: "" },
      ],
      destination: {
        name: "ops-mail",
        type: "email",
        emails: ["ops@acme.co"],
        template: "prebuilt_default",
        metadata: {},
      } as any,
    });
    await flushPromises();
    form = getForm(wrapper);
    expect(form.state.values.destination_type).toBe("custom");
    expect(wrapper.vm.getFormattedTemplates).toContain("prebuilt_default");

    await form.handleSubmit();
    await flushPromises();

    expect(hoisted.mockUpdatePrebuilt).not.toHaveBeenCalled();
    const saved = (destinationService.update as any).mock.calls[0][0].data;
    expect(saved.template).toBe("prebuilt_default");
    expect(saved.emails).toEqual(["ops@acme.co"]);
  });

  it("EDIT mode: a custom webhook to a ServiceNow URL stays custom and keeps its token header", async () => {
    const headers = { Authorization: "Bearer tok" };
    const customServiceNow: any = {
      name: "snow-token",
      url: "https://acme.service-now.com/api/now/table/incident",
      type: "http",
      method: "post",
      template: "prebuilt_servicenow",
      skip_tls_verify: false,
      headers,
      metadata: {},
    };
    wrapper = mountComp({ isAlerts: true, destination: customServiceNow });
    await flushPromises();
    const form = getForm(wrapper);

    expect(form.state.values.destination_type).toBe("custom");
    expect(form.state.values.apiHeaders).toEqual([{ key: "Authorization", value: "Bearer tok" }]);

    await form.handleSubmit();
    await flushPromises();

    expect(hoisted.mockUpdatePrebuilt).not.toHaveBeenCalled();
    expect((destinationService.update as any).mock.calls[0][0].data.headers).toEqual(headers);
  });

  it.each([
    [
      "email",
      // The server does not store metadata for email, so the template is its only marker.
      {
        name: "ops-mail",
        type: "email",
        emails: ["ops@acme.co"],
        template: "prebuilt_email",
        metadata: {},
      },
    ],
    [
      "pagerduty",
      {
        name: "pd-api",
        type: "http",
        method: "post",
        url: "https://events.pagerduty.com/v2/enqueue",
        destination_type_name: "pagerduty",
        skip_tls_verify: false,
        headers: {},
        metadata: {},
      },
    ],
  ])(
    "EDIT mode: a %s destination the server treats as prebuilt opens as prebuilt",
    async (type, destination: any) => {
      wrapper = mountComp({ isAlerts: true, destination });
      await flushPromises();

      expect(getForm(wrapper).state.values.destination_type).toBe(type);
    },
  );

  it("restores PagerDuty severity from its substitution metadata on edit", async () => {
    const existingPagerDuty = {
      name: "pagerduty-alerts",
      url: "https://events.pagerduty.com/v2/enqueue",
      type: "http",
      method: "post",
      destination_type_name: "pagerduty",
      template: "prebuilt_pagerduty",
      skip_tls_verify: false,
      headers: {},
      metadata: {
        prebuilt_type: "pagerduty",
        routing_key: "x".repeat(32),
        severity: "critical",
        source: "openobserve",
      },
    };
    wrapper = mountComp({ isAlerts: true, destination: existingPagerDuty });
    await flushPromises();

    const credentials = getForm(wrapper).state.values.credentials;
    expect(credentials.integrationKey).toBe("x".repeat(32));
    expect(credentials.severity).toBe("critical");
  });

  it.each([
    ["https://events.eu.pagerduty.com/v2/enqueue", true],
    ["https://events.pagerduty.com/v2/enqueue", false],
  ])("restores the PagerDuty EU region toggle from the saved URL %s", async (url, euRegion) => {
    const existingPagerDuty = {
      name: "pagerduty-alerts",
      url,
      type: "http",
      method: "post",
      destination_type_name: "pagerduty",
      template: "prebuilt_pagerduty",
      skip_tls_verify: false,
      headers: {},
      metadata: { prebuilt_type: "pagerduty", routing_key: "x".repeat(32), severity: "critical" },
    };
    wrapper = mountComp({ isAlerts: true, destination: existingPagerDuty });
    await flushPromises();

    expect(getForm(wrapper).state.values.credentials.euRegion).toBe(euRegion);
  });

  // The DOM wiring that makes Enter-in-any-field AND the footer Save submit the
  // ONE form: the single credential-bearing <form> carries the OForm id, the Save
  // button is type=submit associated to that same id, and there is no second form
  // to steal the submit. (The submit→save behavior itself is proven deterministically
  // by the handleSubmit test above; dispatching the native submit event is
  // fire-and-forget/flaky per the playbook, so we assert the association instead.)
  it("Enter/Save wiring: one <form id=add-destination-form> + a submit button bound to it", async () => {
    wrapper = mountComp({ isAlerts: true });
    await toValidSlack(wrapper);

    const forms = wrapper.findAll("form");
    expect(forms.length).toBe(1);
    expect(forms[0].attributes("id")).toBe("add-destination-form");

    const save = wrapper.find('[data-test="add-destination-submit-btn"]');
    expect(save.attributes("type")).toBe("submit");
    expect(save.attributes("form")).toBe("add-destination-form");
  });
});

describe("AddDestination - Slack setup flow", () => {
  const VALID_SLACK = "https://hooks.slack.com/services/T000/B000/xxxxxxxx";

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.mockCreatePrebuilt.mockResolvedValue(undefined);
    hoisted.mockUpdatePrebuilt.mockResolvedValue(undefined);
    hoisted.mockGeneratePreview.mockResolvedValue("preview");
    hoisted.mockLastTestResult = null;
  });

  // Pinned, not inherited: web/.env sets VITE_OPENOBSERVE_ENTERPRISE=true, so an
  // unset flag passes locally and fails in CI, where it is false.
  const selectSlack = async (isCloud = true, isEnterprise = true) => {
    config.isCloud = isCloud ? "true" : "false";
    config.isEnterprise = isEnterprise ? "true" : "false";
    wrapper = mountComp({ isAlerts: true });
    wrapper.vm.selectDestinationType("slack");
    await nextTick();
    return getForm(wrapper);
  };

  it("defaults a newly selected Slack destination to disconnected OAuth", async () => {
    const form = await selectSlack();

    expect(form.state.values.slack_setup_method).toBe("oauth");
    expect(wrapper.find('[data-test="slack-destination-setup"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="slack-oauth-connect-button"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="slack-webhook-url-input"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="destination-preview-button"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="destination-test-button"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="add-destination-submit-btn"]').exists()).toBe(false);
  });

  it("falls back to the webhook flow on open source, where the manifest is unavailable", async () => {
    const form = await selectSlack(false, false);

    expect(form.state.values.slack_setup_method).toBe("webhook");
    expect(wrapper.find('[data-test="slack-setup-method-manifest"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="slack-oauth-connect-button"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="slack-manifest-stepper"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="slack-webhook-url-input"]').exists()).toBe(true);
  });

  it("defaults self-hosted Slack to manifest and never renders Connect Slack", async () => {
    const form = await selectSlack(false);

    expect(form.state.values.slack_setup_method).toBe("manifest");
    expect(wrapper.find('[data-test="slack-setup-method-manifest"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="slack-oauth-connect-button"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="slack-manifest-stepper"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="destination-preview-button"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="destination-test-button"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="add-destination-submit-btn"]').exists()).toBe(false);
  });

  it("reveals self-hosted final actions only at the manifest webhook step", async () => {
    const form = await selectSlack(false);
    form.setFieldValue("name", "self-hosted-slack");
    await nextTick();

    await wrapper.find('[data-test="slack-manifest-continue-button"]').trigger("click");
    expect(wrapper.find('[data-test="destination-preview-button"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="destination-test-button"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="add-destination-submit-btn"]').exists()).toBe(false);

    await wrapper.find('[data-test="slack-manifest-open-slack"]').trigger("click");
    await nextTick();

    expect(wrapper.find('[data-test="destination-preview-button"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="destination-test-button"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="add-destination-submit-btn"]').exists()).toBe(true);
  });

  it("saves manifest setup metadata without including the webhook secret", async () => {
    const form = await selectSlack(false);
    form.setFieldValue("name", "self-hosted-slack");
    await nextTick();
    await wrapper.find('[data-test="slack-manifest-continue-button"]').trigger("click");
    await wrapper.find('[data-test="slack-manifest-open-slack"]').trigger("click");
    form.setFieldValue("slack_app_name", "Operations Alerts");
    form.setFieldValue("credentials", { webhookUrl: VALID_SLACK, channel: "" });
    await nextTick();

    await form.handleSubmit();
    await flushPromises();

    expect(hoisted.mockCreatePrebuilt).toHaveBeenCalledWith(
      "slack",
      "self-hosted-slack",
      { webhookUrl: VALID_SLACK, channel: "" },
      {},
      false,
      undefined,
      {
        setup_method: "manifest",
        slack_app_name: "Operations Alerts",
      },
    );
    const serializedCall = JSON.stringify(hoisted.mockCreatePrebuilt.mock.calls[0]);
    expect(serializedCall.split(VALID_SLACK)).toHaveLength(2);
  });

  it("blocks manifest creation until its webhook is valid", async () => {
    const form = await selectSlack(false);
    form.setFieldValue("name", "self-hosted-slack");
    await nextTick();
    await wrapper.find('[data-test="slack-manifest-continue-button"]').trigger("click");
    await wrapper.find('[data-test="slack-manifest-open-slack"]').trigger("click");
    form.setFieldValue("credentials", { webhookUrl: "https://example.com/not-slack", channel: "" });

    await form.handleSubmit();
    await flushPromises();

    expect(form.state.isValid).toBe(false);
    expect(hoisted.mockCreatePrebuilt).not.toHaveBeenCalled();
  });

  it("reveals final actions only after OAuth has connected", async () => {
    const form = await selectSlack();
    expect(wrapper.find('[data-test="destination-preview-button"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="destination-test-button"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="add-destination-submit-btn"]').exists()).toBe(false);

    form.setFieldValue("credentials", { webhookUrl: VALID_SLACK, channel: "alerts" });
    await nextTick();
    expect(wrapper.find('[data-test="destination-preview-button"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="destination-test-button"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="add-destination-submit-btn"]').exists()).toBe(false);

    form.setFieldValue("slack_team_id", "T000");
    form.setFieldValue("slack_team_name", "Acme");
    form.setFieldValue("slack_channel_id", "B000");
    await nextTick();

    expect(wrapper.find('[data-test="destination-preview-button"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="destination-test-button"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="add-destination-submit-btn"]').exists()).toBe(true);
  });

  it("switches to one direct-webhook form and clears stale test state", async () => {
    const form = await selectSlack();

    form.setFieldValue("credentials", { webhookUrl: VALID_SLACK, channel: "alerts" });
    form.setFieldValue("slack_team_id", "T000");
    form.setFieldValue("slack_team_name", "Acme");
    form.setFieldValue("slack_channel_id", "B000");
    await nextTick();

    hoisted.mockClearTestResult.mockClear();
    await wrapper.find('[data-test="slack-setup-method-webhook"]').trigger("click");
    await nextTick();

    expect(form.state.values.slack_setup_method).toBe("webhook");
    expect(wrapper.findAll('[data-test="add-destination-name-input"]')).toHaveLength(1);
    expect(wrapper.findAll('[data-test="slack-webhook-url-input"]')).toHaveLength(1);
    expect(wrapper.find('[data-test="slack-channel-input"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="prebuilt-additional-settings"]').exists()).toBe(true);
    expect(hoisted.mockClearTestResult).toHaveBeenCalledTimes(1);
    expect(form.state.values.credentials).toEqual({ webhookUrl: "", channel: "" });
    expect(form.state.values.slack_team_id).toBe("");
    expect(form.state.values.slack_team_name).toBe("");
    expect(form.state.values.slack_channel_id).toBe("");

    hoisted.mockClearTestResult.mockClear();
    await wrapper.find('[data-test="slack-setup-method-oauth"]').trigger("click");
    expect(form.state.values.slack_setup_method).toBe("oauth");
    expect(wrapper.find('[data-test="slack-webhook-url-input"]').exists()).toBe(false);
    expect(hoisted.mockClearTestResult).toHaveBeenCalledTimes(1);
  });

  it("submits existing-webhook setup without entering OAuth", async () => {
    const form = await selectSlack();
    await wrapper.find('[data-test="slack-setup-method-webhook"]').trigger("click");
    form.setFieldValue("name", "slack-webhook");
    form.setFieldValue("credentials", { webhookUrl: VALID_SLACK, channel: "#operations" });
    await nextTick();

    await form.handleSubmit();
    await flushPromises();

    expect(hoisted.mockCreatePrebuilt).toHaveBeenCalledWith(
      "slack",
      "slack-webhook",
      { webhookUrl: VALID_SLACK, channel: "#operations" },
      {},
      false,
      undefined,
      { setup_method: "webhook" },
    );
  });

  it("shows the Slack test result without workspace or channel details", async () => {
    hoisted.mockLastTestResult = { success: true, statusCode: 200 };
    await selectSlack();
    await nextTick();

    const result = wrapper.findComponent({ name: "DestinationTestResult" });
    expect(result.props("result")).toEqual({ success: true, statusCode: 200 });
    expect(JSON.stringify(result.props())).not.toMatch(/workspace|channel/i);
  });

  it("clears a successful test result when the webhook credentials change", async () => {
    hoisted.mockLastTestResult = { success: true, statusCode: 200 };
    const form = await selectSlack();
    form.setFieldValue("credentials", { webhookUrl: VALID_SLACK, channel: "" });
    await nextTick();

    hoisted.mockClearTestResult.mockClear();
    form.setFieldValue(
      "credentials.webhookUrl",
      "https://hooks.slack.com/services/T000/B000/replacement",
    );
    await nextTick();

    expect(hoisted.mockClearTestResult).toHaveBeenCalledTimes(1);
  });

  it("never sends the Slack workspace, channel, or webhook to analytics", async () => {
    const workspace = "Private Operations Workspace";
    const channel = "#private-operations";
    const secret = "https://hooks.slack.com/services/T000/B000/private-analytics-secret";
    hoisted.mockTestPrebuilt.mockResolvedValue({
      success: true,
      statusCode: 200,
    });
    const form = await selectSlack();
    form.setFieldValue("name", "slack-private");
    form.setFieldValue("slack_team_id", "T000");
    form.setFieldValue("slack_team_name", workspace);
    form.setFieldValue("slack_channel_id", "B000");
    form.setFieldValue("credentials", { webhookUrl: secret, channel });
    await nextTick();

    await wrapper.find('[data-test="destination-preview-button"]').trigger("click");
    await wrapper.find('[data-test="destination-test-button"]').trigger("click");
    await form.handleSubmit();
    await flushPromises();

    const analyticsPayload = JSON.stringify(hoisted.mockTrack.mock.calls);
    expect(analyticsPayload).not.toContain(workspace);
    expect(analyticsPayload).not.toContain(channel);
    expect(analyticsPayload).not.toContain(secret);
  });

  it("treats legacy Slack edits as webhook setup and never renders the wizard", async () => {
    const existingSlack = {
      name: "legacy-slack",
      url: VALID_SLACK,
      type: "http",
      method: "post",
      destination_type_name: "slack",
      template: "prebuilt_slack",
      skip_tls_verify: false,
      headers: {},
      metadata: { prebuilt_type: "slack" },
    };
    wrapper = mountComp({ isAlerts: true, destination: existingSlack });
    await flushPromises();
    const form = getForm(wrapper);

    expect(form.state.values.slack_setup_method).toBe("webhook");
    expect(wrapper.find('[data-test="slack-destination-setup"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="prebuilt-form"]').exists()).toBe(true);

    await form.handleSubmit();
    await flushPromises();
    expect(hoisted.mockUpdatePrebuilt).toHaveBeenCalledWith(
      "slack",
      "legacy-slack",
      "legacy-slack",
      { webhookUrl: VALID_SLACK, channel: "" },
      {},
      false,
      "prebuilt_slack",
      { setup_method: "webhook" },
      '"r0"', // the ETag the stored copy was read with
      { prebuilt_type: "slack" },
    );
  });

  it("recognizes an explicitly saved webhook setup during edit", async () => {
    const existingSlack = {
      name: "saved-webhook-slack",
      url: VALID_SLACK,
      type: "http",
      method: "post",
      destination_type_name: "slack",
      template: "prebuilt_slack",
      skip_tls_verify: false,
      headers: {},
      metadata: { prebuilt_type: "slack", setup_method: "webhook" },
    };
    wrapper = mountComp({ isAlerts: true, destination: existingSlack });
    await flushPromises();

    expect(getForm(wrapper).state.values.slack_setup_method).toBe("webhook");
    expect(wrapper.find('[data-test="slack-destination-setup"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="slack-webhook-url-input"] input').attributes("type")).toBe(
      "password",
    );
  });

  it("preserves manifest metadata while editing through the direct webhook form", async () => {
    const existingSlack = {
      name: "manifest-slack",
      url: VALID_SLACK,
      type: "http",
      method: "post",
      destination_type_name: "slack",
      template: "prebuilt_slack",
      skip_tls_verify: false,
      headers: {},
      metadata: {
        prebuilt_type: "slack",
        setup_method: "manifest",
        slack_app_name: "Operations Alerts",
      },
    };
    wrapper = mountComp({ isAlerts: true, destination: existingSlack });
    await flushPromises();
    const form = getForm(wrapper);

    expect(form.state.values.slack_setup_method).toBe("manifest");
    expect(form.state.values.slack_app_name).toBe("Operations Alerts");
    expect(wrapper.find('[data-test="slack-destination-setup"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="slack-webhook-url-input"] input').attributes("type")).toBe(
      "password",
    );

    await form.handleSubmit();
    await flushPromises();

    expect(hoisted.mockUpdatePrebuilt).toHaveBeenCalledWith(
      "slack",
      "manifest-slack",
      "manifest-slack",
      { webhookUrl: VALID_SLACK, channel: "" },
      {},
      false,
      "prebuilt_slack",
      {
        setup_method: "manifest",
        slack_app_name: "Operations Alerts",
      },
      '"r0"', // the ETag the stored copy was read with
      {
        prebuilt_type: "slack",
        setup_method: "manifest",
        slack_app_name: "Operations Alerts",
      },
    );
  });

  it("downgrades OAuth metadata when its webhook is replaced during edit", async () => {
    const existingSlack = {
      name: "oauth-slack",
      url: VALID_SLACK,
      type: "http",
      method: "post",
      destination_type_name: "slack",
      template: "prebuilt_slack",
      skip_tls_verify: false,
      headers: {},
      metadata: {
        prebuilt_type: "slack",
        credential_channel: "#ops",
        setup_method: "oauth",
        slack_team_id: "T000",
        slack_team_name: "Acme",
        slack_channel_id: "B000",
      },
    };
    wrapper = mountComp({ isAlerts: true, destination: existingSlack });
    await flushPromises();
    const form = getForm(wrapper);
    const replacement = "https://hooks.slack.com/services/T111/B111/replacement";

    form.setFieldValue("credentials.webhookUrl", replacement);
    await form.handleSubmit();
    await flushPromises();

    expect(hoisted.mockUpdatePrebuilt).toHaveBeenCalledWith(
      "slack",
      "oauth-slack",
      "oauth-slack",
      { webhookUrl: replacement, channel: "#ops" },
      {},
      false,
      "prebuilt_slack",
      { setup_method: "webhook" },
      '"r0"', // the ETag the stored copy was read with
      {
        prebuilt_type: "slack",
        credential_channel: "#ops",
        setup_method: "oauth",
        slack_team_id: "T000",
        slack_team_name: "Acme",
        slack_channel_id: "B000",
      },
    );
  });

  it("downgrades manifest metadata when its webhook is replaced during edit", async () => {
    const existingSlack = {
      name: "manifest-slack",
      url: VALID_SLACK,
      type: "http",
      method: "post",
      destination_type_name: "slack",
      template: "prebuilt_slack",
      skip_tls_verify: false,
      headers: {},
      metadata: {
        prebuilt_type: "slack",
        setup_method: "manifest",
        slack_app_name: "Operations Alerts",
      },
    };
    wrapper = mountComp({ isAlerts: true, destination: existingSlack });
    await flushPromises();
    const form = getForm(wrapper);
    const replacement = "https://hooks.slack.com/services/T222/B222/replacement";

    form.setFieldValue("credentials.webhookUrl", replacement);
    await form.handleSubmit();
    await flushPromises();

    expect(hoisted.mockUpdatePrebuilt).toHaveBeenCalledWith(
      "slack",
      "manifest-slack",
      "manifest-slack",
      { webhookUrl: replacement, channel: "" },
      {},
      false,
      "prebuilt_slack",
      { setup_method: "webhook" },
      '"r0"', // the ETag the stored copy was read with
      {
        prebuilt_type: "slack",
        setup_method: "manifest",
        slack_app_name: "Operations Alerts",
      },
    );
  });

  it("does not log a rejected save error containing the webhook", async () => {
    const secret = "https://hooks.slack.com/services/T000/B000/private";
    const error = Object.assign(new Error("save failed"), {
      config: { data: JSON.stringify({ url: secret }) },
    });
    hoisted.mockCreatePrebuilt.mockRejectedValue(error);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const form = await selectSlack();
    form.setFieldValue("name", "slack-alerts");
    form.setFieldValue("slack_setup_method", "webhook");
    form.setFieldValue("credentials", { webhookUrl: secret, channel: "" });

    await form.handleSubmit();
    await flushPromises();

    expect(hoisted.mockCreatePrebuilt).toHaveBeenCalledTimes(1);

    const logged = consoleError.mock.calls
      .flat()
      .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
      .join(" ");
    expect(consoleError.mock.calls.flat()).not.toContain(error);
    expect(logged).not.toContain(secret);
    consoleError.mockRestore();
  });
});

describe("AddDestination — email recipients are org users", () => {
  const ORG_USERS = [
    { email: "alice@acme.io", role: "admin" },
    { email: "bob@acme.io", role: "member" },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(usersService.orgUsers).mockResolvedValue({ data: { data: ORG_USERS } } as any);
    vi.mocked(usersService.getRoles).mockResolvedValue({
      data: [{ label: "Admin", value: "admin" }],
    } as any);
  });

  const mountEmailForm = async () => {
    const wrapper = mountComp({ isAlerts: true });
    const form = getForm(wrapper);
    form.setFieldValue("destination_type", "custom");
    form.setFieldValue("type", "email");
    await flushPromises();
    await nextTick();
    return { wrapper, form };
  };

  it("offers the organization's users as recipient options", async () => {
    const { wrapper } = await mountEmailForm();

    expect(usersService.orgUsers).toHaveBeenCalledWith(store.state.selectedOrganization.identifier);

    const select = wrapper.find('[data-test="add-destination-emails-select"]');
    expect(select.exists()).toBe(true);
    expect(wrapper.vm.orgUserOptions).toEqual([
      { label: "alice@acme.io", value: "alice@acme.io" },
      { label: "bob@acme.io", value: "bob@acme.io" },
    ]);
  });

  it("leaves the picker empty rather than breaking the form when the fetch fails", async () => {
    vi.mocked(usersService.orgUsers).mockRejectedValue(new Error("403"));

    const { wrapper } = await mountEmailForm();

    expect(wrapper.vm.orgUserOptions).toEqual([]);
    expect(wrapper.find('[data-test="add-destination-emails-select"]').exists()).toBe(true);
  });

  it("opens the create-user drawer from the action under the options", async () => {
    const { wrapper } = await mountEmailForm();

    expect(wrapper.vm.showCreateUser).toBe(false);
    wrapper.vm.openCreateUser();
    await nextTick();

    const addUser = wrapper.findComponent({ name: "AddUser" });
    expect(addUser.props("open")).toBe(true);
    // A sidebar, not a dialog stacked on the destination form.
    expect(addUser.props("container")).toBe("drawer");
  });

  it("refreshes the list and selects the user that was just created", async () => {
    const { wrapper, form } = await mountEmailForm();
    wrapper.vm.openCreateUser();

    vi.mocked(usersService.orgUsers).mockResolvedValue({
      data: { data: [...ORG_USERS, { email: "carol@acme.io", role: "member" }] },
    } as any);

    await wrapper
      .findComponent({ name: "AddUser" })
      .vm.$emit("updated", { email: "carol@acme.io" });
    await flushPromises();

    // The round trip ends where the user was heading: a recipient chosen.
    expect(wrapper.vm.orgUserOptions).toHaveLength(3);
    expect(form.state.values.emails).toContain("carol@acme.io");
    expect(wrapper.vm.showCreateUser).toBe(false);
  });

  it("infers the new user when the event carries no email", async () => {
    const { wrapper, form } = await mountEmailForm();

    vi.mocked(usersService.orgUsers).mockResolvedValue({
      data: { data: [...ORG_USERS, { email: "dan@acme.io", role: "member" }] },
    } as any);

    await wrapper.findComponent({ name: "AddUser" }).vm.$emit("updated");
    await flushPromises();

    expect(form.state.values.emails).toContain("dan@acme.io");
  });

  it("does not duplicate a recipient that is already selected", async () => {
    const { wrapper, form } = await mountEmailForm();
    form.setFieldValue("emails", ["alice@acme.io"]);

    await wrapper
      .findComponent({ name: "AddUser" })
      .vm.$emit("updated", { email: "alice@acme.io" });
    await flushPromises();

    expect(form.state.values.emails).toEqual(["alice@acme.io"]);
  });

  it("passes the org's own roles to the create-user drawer", async () => {
    const { wrapper } = await mountEmailForm();

    expect(usersService.getRoles).toHaveBeenCalled();
    expect(wrapper.findComponent({ name: "AddUser" }).props("roles")).toEqual([
      { label: "Admin", value: "admin" },
    ]);
  });
});

describe("AddDestination - Slack app type (MK-7)", () => {
  const SlackAppFormStub = {
    name: "SlackAppDestinationForm",
    props: ["destination", "templates"],
    emits: ["saved", "cancel"],
    template: '<div data-test="slack-app-form-stub"></div>',
  };
  const zo = (store.state as any).zoConfig;
  let slackWas: unknown;

  const mountWithForm = (props: Record<string, any> = {}) =>
    mount(AddDestination, {
      props: { templates: [], destination: null, isAlerts: true, ...props },
      global: {
        plugins: [i18n, store],
        stubs: {
          SlackAppDestinationForm: SlackAppFormStub,
          SlackAppSwitchBanner: true,
          PrebuiltDestinationSelector: {
            name: "PrebuiltDestinationSelector",
            template: '<div data-test="prebuilt-destination-selector-stub"></div>',
            props: ["modelValue", "searchQuery", "slackApp", "unavailableReason", "canManageSlack"],
            emits: ["update:modelValue", "select", "update:searchQuery"],
          },
          AddUser: true,
          DestinationPreview: true,
          AppTabs: true,
        },
      },
    });

  beforeEach(() => {
    slackWas = zo.slack_enabled;
    zo.slack_enabled = true;
    config.isEnterprise = "true";
  });
  afterEach(() => {
    zo.slack_enabled = slackWas;
  });

  it("offers the Slack app tile only while Slack is on", async () => {
    wrapper = mountWithForm();
    const picker = wrapper.findComponent({ name: "PrebuiltDestinationSelector" });
    expect(picker.props("slackApp")).toBe(true);
    wrapper.unmount();
    zo.slack_enabled = false;
    wrapper = mountWithForm();
    expect(wrapper.findComponent({ name: "PrebuiltDestinationSelector" }).props("slackApp")).toBe(
      false,
    );
  });

  it("passes the picker why the Slack app is off", async () => {
    const reasonWas = zo.slack_disabled_reason;
    try {
      zo.slack_enabled = false;
      for (const reason of ["flag", "master_key", "super_cluster"]) {
        zo.slack_disabled_reason = reason;
        wrapper = mountWithForm();
        const picker = wrapper.findComponent({ name: "PrebuiltDestinationSelector" });
        expect(picker.props("unavailableReason")).toBe(reason);
        wrapper.unmount();
      }
      config.isEnterprise = "false";
      zo.slack_disabled_reason = "flag";
      wrapper = mountWithForm();
      expect(
        wrapper.findComponent({ name: "PrebuiltDestinationSelector" }).props("unavailableReason"),
      ).toBe("edition");
    } finally {
      zo.slack_disabled_reason = reasonWas;
    }
  });

  it("tells the picker whether the user is an org admin who can turn Slack on", async () => {
    const adminWas = zo.is_org_admin;
    try {
      zo.slack_enabled = false;
      zo.is_org_admin = true;
      wrapper = mountWithForm();
      expect(
        wrapper.findComponent({ name: "PrebuiltDestinationSelector" }).props("canManageSlack"),
      ).toBe(true);
      wrapper.unmount();
      zo.is_org_admin = false;
      wrapper = mountWithForm();
      expect(
        wrapper.findComponent({ name: "PrebuiltDestinationSelector" }).props("canManageSlack"),
      ).toBe(false);
    } finally {
      zo.is_org_admin = adminWas;
    }
  });

  it("swaps the webhook fields and footer for the Slack app form", async () => {
    wrapper = mountWithForm();
    wrapper.vm.selectDestinationType("slack_app");
    await flushPromises();
    expect(wrapper.find('[data-test="slack-app-form-stub"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="add-destination-submit-btn"]').exists()).toBe(false);
    expect(wrapper.findComponent({ name: "PrebuiltDestinationSelector" }).exists()).toBe(true);
  });

  it("opens a refused switch in the prefilled Slack app form", async () => {
    switchRoute.query = {
      name: "alerts-test",
      slack_app_installation: "inst-test",
      slack_app_refusal: "shared_channel_unconfirmed",
    };
    try {
      wrapper = mountWithForm({
        destination: {
          name: "alerts-test",
          type: "http",
          template: "prebuilt_slack",
          url: "https://hooks.slack.com/services/T0000TEST/B0000TEST/secret",
          metadata: { slack_channel_id: "C0000TEST", slack_team_id: "T0000TEST" },
        },
      });
      await flushPromises();
      const form = wrapper.findComponent({ name: "SlackAppDestinationForm" });
      expect(form.exists()).toBe(true);
      expect(form.props("destination")).toMatchObject({
        name: "alerts-test",
        type: "slack_app",
        installation_id: "inst-test",
        channel_id: "C0000TEST",
        template: "prebuilt_slack",
        previous_webhook: { url: "https://hooks.slack.com/services/T0000TEST/B0000TEST/secret" },
      });
    } finally {
      switchRoute.query = {};
    }
  });

  it("edits a Slack app destination with the same form, and closes once it saved", async () => {
    const destination = {
      name: "sre-prod-slack",
      type: "slack_app",
      template: "prebuilt_slack",
      installation_id: "inst-1",
      channel_id: "C9",
      channel_name: "sre-prod",
    };
    wrapper = mountWithForm({ destination });
    await flushPromises();
    const form = wrapper.findComponent({ name: "SlackAppDestinationForm" });
    expect(form.props("destination")).toMatchObject({ name: "sre-prod-slack" });
    expect(wrapper.findComponent({ name: "PrebuiltDestinationSelector" }).exists()).toBe(false);
    form.vm.$emit("saved");
    await flushPromises();
    expect(wrapper.emitted("get:destinations")).toHaveLength(1);
    expect(wrapper.emitted("cancel:hideform")).toHaveLength(1);
  });
});

describe("AddDestination — email destinations", () => {
  const TEMPLATES = [
    { name: "email_tpl", type: "email", body: "" },
    { name: "raw_http_tpl", type: "http", kind: "custom", body: "" },
    { name: "content_tpl", type: "http", kind: "content", body: "" },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(usersService.orgUsers).mockResolvedValue({ data: { data: [] } } as any);
    vi.mocked(usersService.getRoles).mockResolvedValue({ data: [] } as any);
  });

  const toPrebuiltEmail = async (w: any) => {
    const form = getForm(w);
    form.setFieldValue("destination_type", "email");
    form.setFieldValue("type", "email");
    form.setFieldValue("credentials", { recipients: ["a@acme.io", "b@acme.io"] });
    await flushPromises();
    return form;
  };

  it("offers content templates alongside email templates, on both paths", async () => {
    wrapper = mountComp({ templates: TEMPLATES });
    const form = getForm(wrapper);
    form.setFieldValue("destination_type", "custom");
    form.setFieldValue("type", "email");
    await nextTick();
    expect(wrapper.vm.getFormattedTemplates).toEqual(["email_tpl", "content_tpl"]);

    await toPrebuiltEmail(wrapper);
    expect(wrapper.vm.prebuiltTemplateOptions.map((o: any) => o.value)).toEqual([
      "prebuilt_email",
      "prebuilt_default",
      "email_tpl",
      "content_tpl",
    ]);
  });

  it("hides Additional Settings for prebuilt email, keeps it for other prebuilt types", async () => {
    wrapper = mountComp();
    await toPrebuiltEmail(wrapper);
    expect(wrapper.find('[data-test="prebuilt-additional-settings"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="add-destination-skip-tls-verify-toggle"]').exists()).toBe(
      false,
    );

    const form = getForm(wrapper);
    form.setFieldValue("destination_type", "teams");
    form.setFieldValue("type", "http");
    form.setFieldValue("credentials", {});
    await flushPromises();
    expect(wrapper.find('[data-test="prebuilt-additional-settings"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="add-destination-skip-tls-verify-toggle"]').exists()).toBe(
      true,
    );
  });

  it("keeps Save hidden for Jira until the create screen has loaded", async () => {
    wrapper = mountComp();
    const form = getForm(wrapper);
    form.setFieldValue("destination_type", "jira");
    form.setFieldValue("type", "http");
    form.setFieldValue("credentials", {
      deployment: "cloud",
      connectedAs: "Alerts Bot",
      projectKey: "OPS",
      issueTypeId: "10004",
    });
    await flushPromises();
    expect(wrapper.find('[data-test="add-destination-submit-btn"]').exists()).toBe(false);
  });

  it("hides Additional Settings for Jira once it is ready to save", async () => {
    wrapper = mountComp();
    const form = getForm(wrapper);
    form.setFieldValue("destination_type", "jira");
    form.setFieldValue("type", "http");
    form.setFieldValue("credentials", {
      deployment: "cloud",
      connectedAs: "Alerts Bot",
      projectKey: "OPS",
      issueTypeId: "10004",
      createMeta: {
        projectName: "Operations",
        issueTypeName: "Bug",
        hasLabels: true,
        requiredFields: [],
      },
    });
    await flushPromises();
    expect(wrapper.find('[data-test="add-destination-submit-btn"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="prebuilt-additional-settings"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="add-destination-skip-tls-verify-toggle"]').exists()).toBe(
      false,
    );
  });

  it("passes the entered recipients to the preview", async () => {
    wrapper = mountComp();
    await toPrebuiltEmail(wrapper);
    expect(wrapper.findComponent({ name: "DestinationPreview" }).props("recipients")).toEqual([
      "a@acme.io",
      "b@acme.io",
    ]);
  });
});
