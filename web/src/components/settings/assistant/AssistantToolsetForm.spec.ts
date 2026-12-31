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

import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import config from "@/aws-exports";
import SecretPicker from "@/components/secrets/SecretPicker.vue";
import { fakeAssistant } from "@/components/ai-assistant/__tests__/fakeAssistant";
import AiToolsetToolPicker from "@/components/ai_toolsets/AiToolsetToolPicker.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import aiToolsets from "@/services/ai_toolsets";

import AssistantToolsetForm from "./AssistantToolsetForm.vue";
import { settingsHarness } from "./assistantSettings.test-helpers";
import en from "@/locales/languages/en-US.json";

const { fake, toast } = vi.hoisted(() => ({
  fake: {
    current: null as ReturnType<
      typeof import("@/components/ai-assistant/__tests__/fakeAssistant").fakeAssistant
    > | null,
  },
  toast: vi.fn(),
}));

vi.mock("@/composables/assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/assistant")>()),
  useAssistantCapability: () => fake.current!.handle,
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast }));
vi.mock("@/components/CodeQueryEditor.vue", () => ({
  __esModule: true,
  default: {
    name: "QueryEditorStub",
    props: ["query"],
    emits: ["update:query"],
    render: () => null,
  },
}));
vi.mock("@/services/ai_toolsets", () => ({
  default: {
    list: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    prebuilt: vi.fn(),
    discover: vi.fn(),
    oauthRedirectUri: vi.fn(),
    sharedAppsAvailable: vi.fn(),
    oauthStart: vi.fn(),
    oauthExchange: vi.fn(),
    oauthDisconnect: vi.fn(),
  },
}));

const STORED = {
  id: "ts_1",
  name: "pagerduty",
  kind: "mcp",
  description: "Pages people",
  data: { url: "https://pd.example/mcp", timeout_seconds: 20, headers: { Authorization: "***" } },
};

const DATADOG = {
  id: "datadog",
  kind: "mcp",
  label: "Datadog",
  revision: 3,
  url_template: "https://mcp.{site}/api/mcp",
  params: [{ name: "site", label: "Site", options: ["datadoghq.com"], default: "datadoghq.com" }],
  auth_options: [{ type: "headers", headers: [{ name: "DD-API-KEY" }] }],
  allowed_tools: ["search_logs"],
  write_tools: [],
  tool_classes: [{ tool: "search_logs", class: "logs" }],
};

const LINEAR = {
  id: "linear",
  kind: "mcp",
  label: "Linear",
  revision: 1,
  url_template: "https://mcp.linear.app/mcp",
  auth_options: [{ type: "headers", headers: [{ name: "Authorization" }] }],
  help: "Use a key from a dedicated user.",
  docs_url: "https://openobserve.ai/docs/integration/ai/toolsets/linear/",
  allowed_tools: ["list_issues", "save_issue", "save_comment"],
  write_tools: ["save_issue", "save_comment"],
  tool_classes: [{ tool: "list_issues", class: "context" }],
};

const OAUTH = {
  ...STORED,
  needs_credentials: false,
  data: {
    url: "https://dt.example/mcp",
    timeout_seconds: 30,
    headers: {},
    auth: {
      type: "oauth_client_credentials",
      token_url: "https://sso.example/token",
      client_id: "id-1",
      client_secret: "***",
    },
    allowed_tools: ["search_*"],
  },
};

const isEnterprise = config.isEnterprise;
// A create form opens on the type step; this query opens the custom MCP fields directly.
const MCP_CREATE = { action: "add", kind: "mcp" };

async function settle() {
  await flushPromises();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flushPromises();
}

async function mountForm(
  props: Record<string, unknown>,
  zoConfig: Record<string, unknown> = {},
  query: Record<string, string> = {},
) {
  const h = settingsHarness(zoConfig);
  await h.router.push({ path: "/settings/ai_toolsets", query });
  const w = mount(AssistantToolsetForm, {
    props: { existing: [], mergeSecrets: true, ...props },
    global: { plugins: h.plugins },
    attachTo: document.body,
  });
  await settle();
  return w;
}

async function save(w: ReturnType<typeof mount>) {
  await w.find("form").trigger("submit");
  await settle();
}

/** An edit saves only once it differs from what loaded. */
async function editDescription(w: ReturnType<typeof mount>, text = "Edited") {
  await w.find('[data-test="ai-toolset-description-input"] textarea').setValue(text);
  await settle();
}

let wrapper: ReturnType<typeof mount> | null = null;

beforeEach(() => {
  fake.current = fakeAssistant("available");
  vi.mocked(aiToolsets.update).mockResolvedValue({ data: {} } as never);
  vi.mocked(aiToolsets.create).mockResolvedValue({ data: {} } as never);
  vi.mocked(aiToolsets.prebuilt).mockResolvedValue({ data: { presets: [DATADOG] } } as never);
  vi.mocked(aiToolsets.discover).mockRejectedValue({ response: { status: 503 } });
  vi.mocked(aiToolsets.oauthRedirectUri).mockResolvedValue({
    data: { redirect_uri: "https://o2.example/web/ai/toolsets/oauth/callback" },
  } as never);
  vi.mocked(aiToolsets.sharedAppsAvailable).mockResolvedValue({
    data: { allow_org_override: true, presets: [] },
  } as never);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  config.isEnterprise = isEnterprise;
  vi.clearAllMocks();
});

const SAVED_DATADOG = {
  id: "ts_dd",
  name: "datadog",
  kind: "mcp",
  description: "Logs and metrics",
  data: {
    schema: 2,
    url: "https://mcp.datadoghq.com/api/mcp",
    timeout_seconds: 45,
    headers: { "DD-API-KEY": "***" },
    allowed_tools: ["search_logs"],
    tool_classes: [{ tool: "search_logs", class: "logs" }],
    preset: { id: "datadog", revision: 3 },
  },
};

const inputValue = (w: ReturnType<typeof mount>, test: string, tag = "input") =>
  (w.find(`[data-test="${test}"] ${tag}`).element as HTMLInputElement | undefined)?.value;

function expectSavedDatadog(w: ReturnType<typeof mount>) {
  expect(inputValue(w, "ai-toolset-name-input")).toBe("datadog");
  expect(inputValue(w, "ai-toolset-description-input", "textarea")).toBe("Logs and metrics");
  expect(inputValue(w, "ai-toolset-mcp-url")).toBe("https://mcp.datadoghq.com/api/mcp");
  expect(inputValue(w, "ai-toolset-mcp-timeout")).toBe("45");
  expect(w.find('[data-test="ai-toolset-header-0-unchanged"]').exists()).toBe(true);
}

/** Mounts as the tab does: the route already says edit, and transitions really run. */
async function mountEdit(h = settingsHarness()) {
  await h.router.push({
    path: "/settings/ai_toolsets",
    query: { action: "edit", id: SAVED_DATADOG.id },
  });
  const w = mount(AssistantToolsetForm, {
    props: { mode: "edit", editId: SAVED_DATADOG.id, existing: [], mergeSecrets: true },
    global: { plugins: h.plugins, stubs: { transition: false } },
    attachTo: document.body,
  });
  await settle();
  await settle();
  return { w, h };
}

describe("AssistantToolsetForm edit loads the saved toolset", () => {
  it("fills every field from the saved toolset", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: SAVED_DATADOG } as never);
    const { w } = await mountEdit();
    wrapper = w;
    expectSavedDatadog(w);
  });

  it("fills them again when the toolset is already cached at mount", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: SAVED_DATADOG } as never);
    const first = await mountEdit();
    first.w.unmount();
    const { w } = await mountEdit(first.h);
    wrapper = w;
    expectSavedDatadog(w);
  });

  it("keeps the saved values when the presets arrive after the toolset", async () => {
    let answer: (value: unknown) => void = () => {};
    vi.mocked(aiToolsets.prebuilt).mockImplementation(
      () => new Promise((resolve) => (answer = resolve)) as never,
    );
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: SAVED_DATADOG } as never);
    const { w } = await mountEdit();
    wrapper = w;
    answer({ data: { presets: [DATADOG] } });
    await settle();
    expectSavedDatadog(w);
  });
});

describe("AssistantToolsetForm", () => {
  it("keeps an unchanged secret as the mask on a merging server", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: STORED } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    expect(w.find('[data-test="ai-toolset-header-0-unchanged"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-toolset-retype-notice"]').exists()).toBe(false);
    expect(w.html()).not.toContain("***");
    await editDescription(w);
    await save(w);
    expect(aiToolsets.update).toHaveBeenCalledWith("acme", "ts_1", {
      description: "Edited",
      data: {
        schema: 2,
        url: "https://pd.example/mcp",
        timeout_seconds: 20,
        headers: { Authorization: "***" },
      },
      region_only: false,
    });
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ message: "Integration updated" }));
  });

  it("sends only the replaced plaintext after Replace", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: STORED } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await w.find('[data-test="ai-toolset-header-0-replace"]').trigger("click");
    await settle();
    await w.find('[data-test="ai-toolset-header-0-input"] input').setValue("Bearer new");
    await save(w);
    expect(vi.mocked(aiToolsets.update).mock.calls[0][2].data).toMatchObject({
      headers: { Authorization: "Bearer new" },
    });
  });

  it("replaces an unchanged header with a picked secret reference", async () => {
    config.isEnterprise = "true";
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: STORED } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    const picker = w
      .findAllComponents(SecretPicker)
      .find((p) => p.props("dataTest") === "ai-toolset-header-0-picker")!;
    expect(picker.props("destinationUrl")).toBe("https://pd.example/mcp");
    picker.vm.$emit("pick", "PD_TOKEN");
    await settle();
    await save(w);
    expect(vi.mocked(aiToolsets.update).mock.calls[0][2].data).toMatchObject({
      headers: { Authorization: "{{secrets.PD_TOKEN}}" },
    });
  });

  it("keeps a typed scheme in front of a picked reference", async () => {
    config.isEnterprise = "true";
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: STORED } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await w.find('[data-test="ai-toolset-header-0-replace"]').trigger("click");
    await settle();
    await w.find('[data-test="ai-toolset-header-0-input"] input').setValue("Bearer ");
    w.findAllComponents(SecretPicker)
      .find((p) => p.props("dataTest") === "ai-toolset-header-0-picker")!
      .vm.$emit("pick", "PD_TOKEN");
    await settle();
    await save(w);
    expect(vi.mocked(aiToolsets.update).mock.calls[0][2].data).toMatchObject({
      headers: { Authorization: "Bearer {{secrets.PD_TOKEN}}" },
    });
  });

  it("offers no picker outside the enterprise build", async () => {
    config.isEnterprise = "false";
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: STORED } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    expect(w.findAllComponents(SecretPicker)).toHaveLength(0);
  });

  it("blocks Save until every secret is typed again without merge, and never sends the mask", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: STORED } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1", mergeSecrets: false }));
    expect(w.find('[data-test="ai-toolset-retype-notice"]').exists()).toBe(true);
    await save(w);
    expect(aiToolsets.update).not.toHaveBeenCalled();
    expect(w.text()).toContain("Enter the value again");
    await w.find('[data-test="ai-toolset-header-0-input"] input').setValue("Bearer typed");
    await save(w);
    const body = vi.mocked(aiToolsets.update).mock.calls[0][2];
    expect(JSON.stringify(body)).not.toContain("***");
    expect(body.data).toMatchObject({ headers: { Authorization: "Bearer typed" } });
  });

  it("shows a view-only toolset with every field disabled, masked secrets and no Save", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: STORED } as never);
    const w = (wrapper = await mountForm({ mode: "view", editId: "ts_1" }));
    const fields = w.get('[data-test="ai-toolset-form-fields"]');
    expect((fields.element as HTMLFieldSetElement).disabled).toBe(true);
    expect(inputValue(w, "ai-toolset-mcp-url")).toBe("https://pd.example/mcp");
    expect(w.find('[data-test="ai-toolset-header-0-unchanged"]').exists()).toBe(true);
    expect(w.html()).not.toContain("***");
    expect(w.find('[data-test="ai-toolset-save-btn"]').exists()).toBe(false);
    expect(aiToolsets.discover).not.toHaveBeenCalled();
    await save(w);
    expect(aiToolsets.update).not.toHaveBeenCalled();
    await w.find('[data-test="ai-toolset-view-close-btn"]').trigger("click");
    expect(w.emitted("done")).toHaveLength(1);
  });

  it("shows the no-access state, not a load error, when the toolset is forbidden", async () => {
    vi.mocked(aiToolsets.get).mockRejectedValue({ response: { status: 403 } });
    const w = (wrapper = await mountForm({ mode: "view", editId: "ts_1" }));
    expect(w.find('[data-test="ai-toolset-form-forbidden"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-toolset-form-load-error"]').exists()).toBe(false);
    expect(aiToolsets.get).toHaveBeenCalledTimes(1);
    await w.find('[data-test="ai-toolset-form-back"]').trigger("click");
    expect(w.emitted("done")).toHaveLength(1);
  });

  it("shows a load error with Retry and Back, never a create form", async () => {
    vi.mocked(aiToolsets.get).mockRejectedValue({ response: { status: 500 } });
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    expect(w.find('[data-test="ai-toolset-form-load-error"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-toolset-save-btn"]').exists()).toBe(false);
    await w.find('[data-test="ai-toolset-form-back"]').trigger("click");
    expect(w.emitted("done")).toHaveLength(1);
  });

  it("saves one of two toolsets whose names already clash", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: { ...STORED, name: "My_Tool" } } as never);
    const existing = [
      { id: "ts_1", name: "My_Tool", agentName: "my-tool" },
      { id: "ts_9", name: "my-tool", agentName: "my-tool" },
    ];
    const w = (wrapper = await mountForm({ editId: "ts_1", existing }));
    await editDescription(w);
    await save(w);
    expect(aiToolsets.update).toHaveBeenCalledTimes(1);
    expect(w.text()).not.toContain("Another integration already reaches");
    expect(
      w.find('[data-test="ai-toolset-name-input"] input').attributes("disabled"),
    ).toBeDefined();
    expect(w.find('[data-test="ai-toolset-name-clash"]').exists()).toBe(false);
    expect(vi.mocked(aiToolsets.update).mock.calls[0][2]).not.toHaveProperty("name");
  });

  it("lets a colliding toolset be renamed, warns about its memory and sends the new name", async () => {
    const flagged = {
      ...STORED,
      name: "My_Tool",
      rename_needed: true,
      agent_name: "my-tool-type-1",
    };
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: flagged } as never);
    const existing = [
      { id: "ts_1", name: "My_Tool", agentName: "my-tool-type-1", renameNeeded: true },
      { id: "ts_9", name: "my-tool", agentName: "my-tool" },
    ];
    const w = (wrapper = await mountForm({ editId: "ts_1", existing }));
    expect(w.find('[data-test="ai-toolset-name-clash"]').text()).toBe("Name collision");
    expect(w.find('[data-test="ai-toolset-agent-name"]').text()).toContain("my-tool-type-1");
    expect(w.find('[data-test="ai-toolset-rename-warning"]').exists()).toBe(false);
    const input = w.find('[data-test="ai-toolset-name-input"] input');
    expect(input.attributes("disabled")).toBeUndefined();
    await input.setValue("other-tool");
    await settle();
    expect(w.find('[data-test="ai-toolset-agent-name"]').text()).toContain("other-tool");
    expect(w.find('[data-test="ai-toolset-rename-warning"]').text()).toContain(
      "Memories might need to be updated",
    );
    await save(w);
    expect(vi.mocked(aiToolsets.update).mock.calls[0][2]).toMatchObject({ name: "other-tool" });
  });

  it("offers no Keep current on a header refused for a changed URL, until the URL is put back", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: STORED } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    const url = w.find('[data-test="ai-toolset-mcp-url"] input');
    const stored = (url.element as HTMLInputElement).value;
    await url.setValue("https://other.example/mcp");
    await settle();
    await save(w);
    expect(w.find('[data-test="ai-toolset-header-0"]').attributes("data-state")).toBe("replacing");
    expect(w.find('[data-test="ai-toolset-header-0-keep"]').exists()).toBe(false);
    await url.setValue(stored);
    await settle();
    await w.find('[data-test="ai-toolset-header-0-keep"]').trigger("click");
    await settle();
    expect(w.find('[data-test="ai-toolset-header-0"]').attributes("data-state")).toBe("unchanged");
  });

  it("asks for every kept secret again when the URL changes, then never sends the mask", async () => {
    const two = {
      ...STORED,
      data: { ...STORED.data, headers: { Authorization: "***", "X-Team": "***" } },
    };
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: two } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await w.find('[data-test="ai-toolset-mcp-url"] input').setValue("https://other.example/mcp");
    await settle();
    expect(w.find('[data-test="ai-toolset-reenter-notice"]').text()).toContain(
      "Enter every secret again",
    );
    await save(w);
    expect(aiToolsets.update).not.toHaveBeenCalled();
    expect(w.find('[data-test="ai-toolset-header-0"]').attributes("data-state")).toBe("replacing");
    expect(w.find('[data-test="ai-toolset-header-1"]').attributes("data-state")).toBe("replacing");
    expect(w.find('[data-test="ai-toolset-reenter-notice"]').exists()).toBe(true);
    await w.find('[data-test="ai-toolset-header-0-input"] input').setValue("Bearer a");
    await w.find('[data-test="ai-toolset-header-1-input"] input').setValue("team-7");
    await save(w);
    const body = vi.mocked(aiToolsets.update).mock.calls[0][2];
    expect(JSON.stringify(body)).not.toContain("***");
    expect(body.data).toMatchObject({ headers: { Authorization: "Bearer a", "X-Team": "team-7" } });
  });

  it("asks for the other secrets again when one is replaced", async () => {
    const two = {
      ...STORED,
      data: { ...STORED.data, headers: { Authorization: "***", "X-Team": "***" } },
    };
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: two } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await w.find('[data-test="ai-toolset-header-1-replace"]').trigger("click");
    await settle();
    await w.find('[data-test="ai-toolset-header-1-input"] input').setValue("team-7");
    await settle();
    expect(w.find('[data-test="ai-toolset-reenter-notice"]').text()).toContain("new or replaced");
    await save(w);
    expect(aiToolsets.update).not.toHaveBeenCalled();
    expect(w.find('[data-test="ai-toolset-header-0"]').attributes("data-state")).toBe("replacing");
  });

  it("maps the server's destination_changed refusal onto the secrets, with no success toast", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: STORED } as never);
    vi.mocked(aiToolsets.update).mockRejectedValue({
      response: {
        status: 400,
        data: {
          code: "invalid_request",
          error_code: "destination_changed",
          fields: ["url"],
          message: "Re-enter every secret",
        },
      },
    });
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await editDescription(w);
    await save(w);
    expect(toast).not.toHaveBeenCalled();
    expect(w.find('[data-test="ai-toolset-form-error"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-reenter-notice"]').text()).toContain(
      "The server dropped the stored secrets",
    );
    expect(w.find('[data-test="ai-toolset-header-0"]').attributes("data-state")).toBe("replacing");
  });

  it("locks the key of a kept secret so a rename cannot drop it", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: STORED } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    expect(
      w.find('[data-test="ai-toolset-header-0-key"] input').attributes("readonly"),
    ).toBeDefined();
    await w.find('[data-test="ai-toolset-header-0-replace"]').trigger("click");
    await settle();
    expect(
      w.find('[data-test="ai-toolset-header-0-key"] input').attributes("readonly"),
    ).toBeUndefined();
    await w.find('[data-test="ai-toolset-header-0-key"] input').setValue("Authorization2");
    await w.find('[data-test="ai-toolset-header-0-keep"]').trigger("click");
    await settle();
    expect(
      (w.find('[data-test="ai-toolset-header-0-key"] input').element as HTMLInputElement).value,
    ).toBe("Authorization");
    await editDescription(w);
    await save(w);
    expect(vi.mocked(aiToolsets.update).mock.calls[0][2].data).toMatchObject({
      headers: { Authorization: "***" },
    });
  });

  it("refuses *** as a typed value and sends an emptied description", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: STORED } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await w.find('[data-test="ai-toolset-description-input"] textarea').setValue("");
    await w.find('[data-test="ai-toolset-header-0-replace"]').trigger("click");
    await settle();
    await w.find('[data-test="ai-toolset-header-0-input"] input').setValue("***");
    await save(w);
    expect(aiToolsets.update).not.toHaveBeenCalled();
    expect(w.text()).toContain("*** is how a kept secret is sent");
    await w.find('[data-test="ai-toolset-header-0-input"] input').setValue("Bearer real");
    await save(w);
    expect(vi.mocked(aiToolsets.update).mock.calls[0][2]).toMatchObject({ description: "" });
  });

  it("offers MCP and skill when adding a toolset, and locks the type on edit", async () => {
    const w = (wrapper = await mountForm({}));
    expect(w.find('[data-test="ai-toolset-type-step"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-toolsets-add-custom-mcp"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-toolsets-add-skill"]').exists()).toBe(true);
    w.unmount();
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: STORED } as never);
    const edit = (wrapper = await mountForm({ editId: "ts_1" }));
    expect(edit.find('[data-test="ai-toolset-type-step"]').exists()).toBe(false);
    expect(edit.getComponent(OFormSelect).props("options")).toEqual([
      expect.objectContaining({ value: "mcp" }),
      expect.objectContaining({ value: "skill" }),
    ]);
  });

  it("treats edit without an id as a load error, never a create form", async () => {
    const w = (wrapper = await mountForm({ mode: "edit" }));
    expect(w.find('[data-test="ai-toolset-form-load-error"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-toolset-form-retry"]').exists()).toBe(false);
    expect(aiToolsets.get).not.toHaveBeenCalled();
  });

  it("names the Integrations permission after a 403 and reports it to the list", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: STORED } as never);
    vi.mocked(aiToolsets.update).mockRejectedValue({ response: { status: 403 } });
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await editDescription(w);
    await save(w);
    expect(w.find('[data-test="ai-toolset-form-error"]').text()).toContain(
      "Integrations permission",
    );
    expect(w.emitted("forbidden")).toHaveLength(1);
  });

  it("shows a refused secret on the form and leaves the page editable", async () => {
    const message = "a {{secrets.NAME}} reference can't be used here (use_denied)";
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: STORED } as never);
    vi.mocked(aiToolsets.update).mockRejectedValue({
      response: { status: 403, data: { message, secret_error: "use_denied" } },
    });
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await editDescription(w);
    await save(w);
    expect(w.find('[data-test="ai-toolset-form-error"]').text()).toContain(message);
    expect(w.emitted("forbidden")).toBeUndefined();
  });

  it("previews the agent name and confirms the create in a toast", async () => {
    const w = (wrapper = await mountForm({}));
    await w.find('[data-test="ai-toolsets-add-custom-mcp"]').trigger("click");
    await w.find('[data-test="ai-toolset-continue-btn"]').trigger("click");
    await settle();
    await w.find('[data-test="ai-toolset-name-input"] input').setValue("my-tool");
    await settle();
    expect(w.find('[data-test="ai-toolset-agent-name"]').text()).toBe(
      `${en.brand.autobot} calls this my-tool`,
    );
    await w.find('[data-test="ai-toolset-mcp-url"] input').setValue("https://x.example/mcp");
    await save(w);
    expect(aiToolsets.create).toHaveBeenCalledWith(
      "acme",
      expect.objectContaining({
        name: "my-tool",
        kind: "mcp",
        region_only: false,
        // A new custom MCP starts with every tool off until the picker turns some on.
        data: expect.objectContaining({ schema: 2, allowed_tools: [] }),
      }),
    );
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Integration added",
      }),
    );
  });

  it("fills a preset's URL, headers and tools, and remembers the preset", async () => {
    const w = (wrapper = await mountForm({}));
    await w.find('[data-test="ai-toolsets-add-datadog"]').trigger("click");
    await w.find('[data-test="ai-toolset-continue-btn"]').trigger("click");
    await settle();
    expect(w.find('[data-test="ai-toolset-mcp-url"] input').element).toHaveProperty(
      "value",
      "https://mcp.datadoghq.com/api/mcp",
    );
    await w.find('[data-test="ai-toolset-header-0-input"] input').setValue("k");
    await save(w);
    const body = vi.mocked(aiToolsets.create).mock.calls[0][1];
    expect(body).toMatchObject({ name: "datadog", kind: "mcp" });
    expect(body.data).toMatchObject({
      url: "https://mcp.datadoghq.com/api/mcp",
      headers: { "DD-API-KEY": "k" },
      allowed_tools: ["search_logs"],
      write_tools: [],
      tool_classes: [{ tool: "search_logs", class: "logs" }],
      preset: { id: "datadog", revision: 3 },
    });
  });

  it("saves a preset's write tools so the agent asks before running them", async () => {
    vi.mocked(aiToolsets.prebuilt).mockResolvedValue({ data: { presets: [LINEAR] } } as never);
    const w = (wrapper = await mountForm({}));
    await w.find('[data-test="ai-toolsets-add-linear"]').trigger("click");
    await w.find('[data-test="ai-toolset-continue-btn"]').trigger("click");
    await settle();
    await w.find('[data-test="ai-toolset-header-0-input"] input').setValue("Bearer k");
    await save(w);
    const body = vi.mocked(aiToolsets.create).mock.calls[0][1];
    expect(body.data).toMatchObject({
      allowed_tools: ["list_issues", "save_issue", "save_comment"],
      write_tools: ["save_issue", "save_comment"],
      preset: { id: "linear", revision: 1 },
    });
  });

  it("links a preset's setup guide in a new tab, and shows no link without one", async () => {
    const plain = { ...LINEAR, id: "plain", label: "Plain", docs_url: undefined };
    vi.mocked(aiToolsets.prebuilt).mockResolvedValue({
      data: { presets: [LINEAR, plain] },
    } as never);
    const w = (wrapper = await mountForm({}));
    await w.find('[data-test="ai-toolsets-add-linear"]').trigger("click");
    await w.find('[data-test="ai-toolset-continue-btn"]').trigger("click");
    await settle();
    const link = w.find('[data-test="ai-toolset-setup-guide-link"]');
    expect(link.text()).toBe("Setup guide");
    expect(link.attributes()).toMatchObject({
      href: LINEAR.docs_url,
      target: "_blank",
      rel: "noopener noreferrer",
    });
    w.unmount();
    const other = (wrapper = await mountForm({}));
    await other.find('[data-test="ai-toolsets-add-plain"]').trigger("click");
    await other.find('[data-test="ai-toolset-continue-btn"]').trigger("click");
    await settle();
    expect(other.find('[data-test="ai-toolset-setup-guide-link"]').exists()).toBe(false);
  });

  it("keeps a stored OAuth client secret and lists the tools on open", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: OAUTH } as never);
    vi.mocked(aiToolsets.discover).mockResolvedValue({
      data: { tools: [{ name: "search_logs", read_only_hint: true }] },
    } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    expect(aiToolsets.discover).toHaveBeenCalledWith("acme", {
      id: "ts_1",
      overrides: expect.objectContaining({
        url: "https://dt.example/mcp",
        auth: expect.objectContaining({ client_id: "id-1", client_secret: "***" }),
      }),
    });
    expect(w.html()).not.toContain("***");
    await editDescription(w);
    await save(w);
    const data = vi.mocked(aiToolsets.update).mock.calls[0][2].data!;
    expect(data.auth).toMatchObject({ client_id: "id-1", client_secret: "***" });
    expect(data.tools_verified_at).toBeTypeOf("number");
  });

  it("replaces a stored OAuth client secret with a picked reference sent to the token URL", async () => {
    config.isEnterprise = "true";
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: OAUTH } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    const picker = w
      .findAllComponents(SecretPicker)
      .find((p) => p.props("dataTest") === "ai-toolset-client-secret-picker")!;
    expect(picker.props("destinationUrl")).toBe(OAUTH.data.auth.token_url);
    picker.vm.$emit("pick", "DT_CLIENT");
    await settle();
    await save(w);
    const data = vi.mocked(aiToolsets.update).mock.calls[0][2].data!;
    expect(data.auth).toMatchObject({ client_secret: "{{secrets.DT_CLIENT}}" });
  });

  it("saves every write entry as destructive except an exact tool the server marks harmless", async () => {
    const write = ["create_*", "drop_index", "purge", "search_logs", "update_monitor", "unlisted"];
    vi.mocked(aiToolsets.get).mockResolvedValue({
      data: {
        ...OAUTH,
        data: { ...OAUTH.data, write_tools: write, destructive_tools: ["stale_*"] },
      },
    } as never);
    vi.mocked(aiToolsets.discover).mockResolvedValue({
      data: {
        tools: [
          // Marked a write by the admin though the server says it only reads.
          { name: "search_logs", read_only_hint: true },
          { name: "drop.index", read_only_hint: false, destructive_hint: true },
          { name: "purge", destructive_hint: null },
          { name: "create_issue", read_only_hint: false, destructive_hint: false },
          { name: "update_monitor", read_only_hint: false, destructive_hint: false },
        ],
      },
    } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await editDescription(w);
    await save(w);
    const data = vi.mocked(aiToolsets.update).mock.calls[0][2].data!;
    expect(data.write_tools).toEqual(write);
    expect(data.destructive_tools).toEqual([
      "create_*",
      "drop_index",
      "purge",
      "search_logs",
      "unlisted",
    ]);
  });

  it("saves no destructive list without a write list, so every write stays destructive", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({
      data: { ...OAUTH, data: { ...OAUTH.data, destructive_tools: ["stale_*"] } },
    } as never);
    vi.mocked(aiToolsets.discover).mockResolvedValue({
      data: { tools: [{ name: "search_logs", read_only_hint: false, destructive_hint: false }] },
    } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await editDescription(w);
    await save(w);
    const data = vi.mocked(aiToolsets.update).mock.calls[0][2].data!;
    expect(data).not.toHaveProperty("write_tools");
    expect(data).not.toHaveProperty("destructive_tools");
  });

  it("re-saving a row saved without tool lists stores the writes the picker shows", async () => {
    const { allowed_tools: _allowed, ...noLists } = OAUTH.data;
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: { ...OAUTH, data: noLists } } as never);
    vi.mocked(aiToolsets.discover).mockResolvedValue({
      data: {
        tools: [
          { name: "search_logs", read_only_hint: true },
          { name: "create_issue", read_only_hint: false, destructive_hint: false },
        ],
      },
    } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await editDescription(w);
    await save(w);
    const data = vi.mocked(aiToolsets.update).mock.calls[0][2].data!;
    expect(data.allowed_tools).toEqual(["search_logs", "create_issue"]);
    expect(data.write_tools).toEqual(["create_issue"]);
    expect(data.destructive_tools).toEqual([]);
  });

  it("re-saving a read-only row saved without tool lists stores an empty write list", async () => {
    const { allowed_tools: _allowed, ...noLists } = OAUTH.data;
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: { ...OAUTH, data: noLists } } as never);
    vi.mocked(aiToolsets.discover).mockResolvedValue({
      data: { tools: [{ name: "search_logs", read_only_hint: true }] },
    } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await editDescription(w);
    await save(w);
    const data = vi.mocked(aiToolsets.update).mock.calls[0][2].data!;
    expect(data.write_tools).toEqual([]);
    expect(data.destructive_tools).toEqual([]);
  });

  it("keeps the stored destructive tools when no current discovery lists the tools", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({
      data: {
        ...OAUTH,
        data: { ...OAUTH.data, write_tools: ["delete_*"], destructive_tools: ["delete_*"] },
      },
    } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await editDescription(w);
    await save(w);
    const data = vi.mocked(aiToolsets.update).mock.calls[0][2].data!;
    expect(data.destructive_tools).toEqual(["delete_*"]);

    w.unmount();
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: OAUTH } as never);
    const fresh = (wrapper = await mountForm({ editId: "ts_1" }));
    await editDescription(fresh);
    await save(fresh);
    const unlisted = vi.mocked(aiToolsets.update).mock.calls[1][2].data!;
    expect(unlisted).not.toHaveProperty("destructive_tools");
  });

  it("makes a write entry added without a current discovery destructive", async () => {
    const stored = (destructive: string[] | undefined) => ({
      data: {
        ...OAUTH,
        data: {
          ...OAUTH.data,
          write_tools: ["create_*", "delete_*"],
          ...(destructive && { destructive_tools: destructive }),
        },
      },
    });
    const addWipe = async (w: ReturnType<typeof mount>) => {
      const picker = w.findComponent(AiToolsetToolPicker);
      picker.vm.$emit("update:lists", {
        allowed: ["search_*"],
        blocked: null,
        write: ["create_*", "delete_*", "wipe_*"],
      });
      await settle();
    };
    vi.mocked(aiToolsets.get).mockResolvedValue(stored(["delete_*"]) as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await addWipe(w);
    await save(w);
    const data = vi.mocked(aiToolsets.update).mock.calls[0][2].data!;
    expect(data.write_tools).toEqual(["create_*", "delete_*", "wipe_*"]);
    // `create_*` keeps its stored state: not destructive.
    expect(data.destructive_tools).toEqual(["delete_*", "wipe_*"]);

    w.unmount();
    vi.mocked(aiToolsets.get).mockResolvedValue(stored(undefined) as never);
    const absent = (wrapper = await mountForm({ editId: "ts_1" }));
    await addWipe(absent);
    await save(absent);
    const kept = vi.mocked(aiToolsets.update).mock.calls[1][2].data!;
    expect(kept).not.toHaveProperty("destructive_tools");
  });

  it("warns about a long skill and saves an edit of only its content", async () => {
    const skill = { ...STORED, kind: "skill", data: { content: "## Old" } };
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: skill } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    expect(w.find('[data-test="ai-toolset-skill-long"]').exists()).toBe(false);
    const editor = w.findComponent({ name: "QueryEditorStub" });
    editor.vm.$emit("update:query", "x".repeat(40_001));
    await settle();
    expect(w.find('[data-test="ai-toolset-skill-long"]').exists()).toBe(true);
    editor.vm.$emit("update:query", "## New");
    await settle();
    await save(w);
    expect(vi.mocked(aiToolsets.update).mock.calls[0][2].data).toEqual({ content: "## New" });
  });

  it("keeps the stored verified time when only the description changes", async () => {
    const verified = { ...STORED, data: { ...STORED.data, tools_verified_at: 1234 } };
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: verified } as never);
    // The re-check on open has not answered yet.
    vi.mocked(aiToolsets.discover).mockImplementation(() => new Promise(() => {}) as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await editDescription(w);
    await save(w);
    expect(vi.mocked(aiToolsets.update).mock.calls[0][2].data).toMatchObject({
      tools_verified_at: 1234,
    });
  });

  it("drops the stored verified time once the URL changes", async () => {
    const verified = { ...STORED, data: { ...STORED.data, headers: {}, tools_verified_at: 1234 } };
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: verified } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await w.find('[data-test="ai-toolset-mcp-url"] input').setValue("https://other.example/mcp");
    await save(w);
    expect(vi.mocked(aiToolsets.update).mock.calls[0][2].data).not.toHaveProperty(
      "tools_verified_at",
    );
  });

  it("sends an emptied skill description as an empty string", async () => {
    const skill = { ...STORED, kind: "skill", data: { content: "## Old" } };
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: skill } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await editDescription(w, "");
    await save(w);
    expect(vi.mocked(aiToolsets.update).mock.calls[0][2]).toHaveProperty("description", "");
  });

  it("sends the loaded updated_at and shows the server's 409 message", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({
      data: { ...STORED, updated_at: 1_700_000_000_123_456 },
    } as never);
    const message = "This integration was changed by someone else. Reload it and try again.";
    vi.mocked(aiToolsets.update).mockRejectedValue({
      response: { status: 409, data: { code: 409, message } },
    });
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await editDescription(w);
    await save(w);
    expect(vi.mocked(aiToolsets.update).mock.calls[0][2]).toHaveProperty(
      "base_updated_at",
      1_700_000_000_123_456,
    );
    expect(w.find('[data-test="ai-toolset-form-error"]').text()).toBe(message);
    expect(toast).not.toHaveBeenCalled();
  });

  it("brings the save error into view, since Save sits below it", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: STORED } as never);
    const message = "header `X-Key` holds a `{{secrets.NAME}}` reference";
    vi.mocked(aiToolsets.update).mockRejectedValue({
      response: { status: 400, data: { code: 400, message } },
    });
    const scrolled: Element[] = [];
    const scrollIntoView = vi.fn(function (this: Element) {
      scrolled.push(this);
    });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      value: scrollIntoView,
      configurable: true,
    });
    try {
      const w = (wrapper = await mountForm({ editId: "ts_1" }));
      await editDescription(w);
      await save(w);
      const banner = w.find('[data-test="ai-toolset-form-error"]');
      expect(banner.text()).toBe(message);
      expect(scrolled.some((el) => el.contains(banner.element))).toBe(true);
    } finally {
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it("keeps Save off until the form differs from what loaded, and off again after an undo", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: STORED } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    const saveBtn = () => w.find('[data-test="ai-toolset-save-btn"]');
    expect(saveBtn().attributes("disabled")).toBeDefined();
    await editDescription(w);
    expect(saveBtn().attributes("disabled")).toBeUndefined();
    await editDescription(w, "Pages people");
    expect(saveBtn().attributes("disabled")).toBeDefined();
    await save(w);
    expect(aiToolsets.update).not.toHaveBeenCalled();
  });

  it("offers the region-only switch only on a super cluster", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: STORED } as never);
    const plain = (wrapper = await mountForm({ editId: "ts_1" }));
    expect(plain.find('[data-test="ai-toolset-region-only"]').exists()).toBe(false);
    plain.unmount();
    const w = (wrapper = await mountForm({ editId: "ts_1" }, { super_cluster_enabled: true }));
    expect(w.find('[data-test="ai-toolset-region-only"]').exists()).toBe(true);
  });
});

describe("AssistantToolsetForm OAuth extra parameters", () => {
  const WITH_PARAMS = {
    ...OAUTH,
    data: {
      ...OAUTH.data,
      auth: { ...OAUTH.data.auth, extra_params: { audience: "***", resource: "***" } },
    },
  };
  const P = (i: number, part = "") => `[data-test="ai-toolset-extra-param-${i}${part}"]`;
  const savedAuth = () => vi.mocked(aiToolsets.update).mock.calls[0][2].data!.auth;

  it("loads stored params masked and sends the mask back for an untouched one", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: WITH_PARAMS } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    expect(inputValue(w, "ai-toolset-extra-param-0-key")).toBe("audience");
    expect(w.find(P(0, "-unchanged")).exists()).toBe(true);
    expect(w.find(P(0, "-key") + " input").attributes("readonly")).toBeDefined();
    expect(w.html()).not.toContain("***");
    expect(w.find('[data-test="ai-toolset-extra-param-help"]').attributes("aria-label")).toContain(
      "audience or resource",
    );
    await editDescription(w);
    await save(w);
    expect(savedAuth()).toMatchObject({ extra_params: { audience: "***", resource: "***" } });
  });

  it("adds, edits and removes params, keeping Save off until something changes", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: WITH_PARAMS } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    const saveBtn = () => w.find('[data-test="ai-toolset-save-btn"]');
    expect(saveBtn().attributes("disabled")).toBeDefined();
    await w.find('[data-test="ai-toolset-extra-param-add"]').trigger("click");
    await settle();
    expect(saveBtn().attributes("disabled")).toBeUndefined();
    await w.find(P(2, "-remove")).trigger("click");
    await settle();
    expect(saveBtn().attributes("disabled")).toBeDefined();
    await w.find('[data-test="ai-toolset-extra-param-add"]').trigger("click");
    await settle();
    await w.find(P(2, "-key") + " input").setValue("tenant");
    await w.find(P(2, "-input") + " input").setValue("t-1");
    await w.find(P(1, "-replace")).trigger("click");
    await settle();
    await w.find(P(1, "-input") + " input").setValue("urn:new");
    await w.find(P(0, "-remove")).trigger("click");
    await settle();
    await save(w);
    expect(savedAuth().extra_params).toEqual({ resource: "urn:new", tenant: "t-1" });
  });

  it("drops extra_params from the body once every param is removed", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: WITH_PARAMS } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await w.find(P(1, "-remove")).trigger("click");
    await settle();
    await w.find(P(0, "-remove")).trigger("click");
    await settle();
    await save(w);
    expect(savedAuth()).not.toHaveProperty("extra_params");
  });

  it.each([
    ["token URL", "ai-toolset-token-url", "token_url", "https://sso2.example/token"],
    ["client ID", "ai-toolset-client-id", "client_id", "id-2"],
  ])(
    "flags the client secret and every masked param in one pass when the %s changes",
    async (_, test, key, value) => {
      vi.mocked(aiToolsets.get).mockResolvedValue({ data: WITH_PARAMS } as never);
      const w = (wrapper = await mountForm({ editId: "ts_1" }));
      await w.find(`[data-test="${test}"] input`).setValue(value);
      await settle();
      await save(w);
      expect(aiToolsets.update).not.toHaveBeenCalled();
      const flagged = ['[data-test="ai-toolset-client-secret"]', P(0), P(1)];
      for (const field of flagged) {
        expect(w.find(field).attributes("data-state")).toBe("replacing");
        expect(w.find(field).text()).toContain(en.aiToolset.reenterSecretForUrl);
        expect(w.find(field).text()).not.toContain(en.assistant.toolsets.secret.keep);
      }
      const typed = {
        "ai-toolset-client-secret": "s3cret",
        "ai-toolset-extra-param-0": "aud-2",
        "ai-toolset-extra-param-1": "urn:2",
      };
      for (const [test, value] of Object.entries(typed))
        await w.find(`[data-test="${test}-input"] input`).setValue(value);
      await settle();
      expect(w.text()).not.toContain(en.aiToolset.reenterSecretForUrl);
      await save(w);
      expect(aiToolsets.update).toHaveBeenCalledTimes(1);
      const body = vi.mocked(aiToolsets.update).mock.calls[0][2];
      expect(JSON.stringify(body)).not.toContain("***");
      expect(savedAuth()).toMatchObject({
        [key]: value,
        client_secret: "s3cret",
        extra_params: { audience: "aud-2", resource: "urn:2" },
      });
    },
  );

  it("keeps Save blocked while any flagged value is still empty", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: WITH_PARAMS } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await w.find('[data-test="ai-toolset-token-url"] input').setValue("https://sso2.example/token");
    await save(w);
    await w.find(P(0, "-input") + " input").setValue("aud-2");
    await save(w);
    expect(aiToolsets.update).not.toHaveBeenCalled();
  });
});

describe("AssistantToolsetForm OAuth authorization code", () => {
  const AUTHORIZE = "https://idp.example/oauth/authorize";
  const PAGERDUTY = {
    id: "pagerduty",
    kind: "mcp",
    label: "PagerDuty",
    revision: 1,
    url_template: "https://mcp.pagerduty.example/mcp",
    auth_options: [
      { type: "oauth_authorization_code", authorize_url: AUTHORIZE, scope: "incidents.read" },
    ],
    allowed_tools: ["list_incidents"],
    write_tools: [],
  };
  const CODE = {
    ...STORED,
    needs_credentials: false,
    data: {
      url: "https://mcp.pagerduty.example/mcp",
      timeout_seconds: 30,
      headers: {},
      auth: {
        type: "oauth_authorization_code",
        authorize_url: AUTHORIZE,
        token_url: "https://idp.example/oauth/token",
        client_id: "app-1",
        client_secret: "***",
        connected_as: "bot@example.com",
        expires_at: 1_900_000_000_000_000,
        access_token: "***",
        refresh_token: "***",
      },
      allowed_tools: ["list_incidents"],
    },
  };
  const NOT_CONNECTED = {
    ...CODE,
    data: {
      ...CODE.data,
      auth: {
        type: "oauth_authorization_code",
        authorize_url: AUTHORIZE,
        token_url: "https://idp.example/oauth/token",
        client_id: "app-1",
        client_secret: "***",
      },
    },
  };
  const connectedAs = (w: ReturnType<typeof mount>) =>
    w.find('[data-test="ai-toolset-oauth-connected-as"]');

  it("shows the code fields and the redirect URI for a preset, and Save-first for Connect", async () => {
    vi.mocked(aiToolsets.prebuilt).mockResolvedValue({ data: { presets: [PAGERDUTY] } } as never);
    const w = (wrapper = await mountForm({}, {}, { action: "add", preset: "pagerduty" }));
    expect(w.find('[data-test="ai-toolset-oauth-connection"]').exists()).toBe(true);
    expect(
      (w.find('[data-test="ai-toolset-authorize-url"] input').element as HTMLInputElement).value,
    ).toBe(AUTHORIZE);
    expect((w.find('[data-test="ai-toolset-scope"] input').element as HTMLInputElement).value).toBe(
      "incidents.read",
    );
    expect(
      (w.find('[data-test="ai-toolset-oauth-redirect-uri"] input').element as HTMLInputElement)
        .value,
    ).toBe("https://o2.example/web/ai/toolsets/oauth/callback");
    expect(w.find('[data-test="ai-toolset-oauth-connect"]').attributes("disabled")).toBeDefined();
    expect(w.find('[data-test="ai-toolset-oauth-connect-blocked"]').text()).toBe(
      en.aiToolset.oauth.saveFirst,
    );
    expect(w.find('[data-test="ai-toolset-oauth-region-note"]').text()).toBe(
      en.aiToolset.oauth.regionNote,
    );
  });

  it("leads Connect to the missing client ID with its error, scrolling only the form", async () => {
    const withTokenUrl = {
      ...PAGERDUTY,
      auth_options: [
        { ...PAGERDUTY.auth_options[0], token_url: "https://idp.example/oauth/token" },
      ],
    };
    // The test before adds the same preset, whose draft would otherwise be offered back.
    localStorage.clear();
    vi.mocked(aiToolsets.prebuilt).mockResolvedValue({
      data: { presets: [withTokenUrl] },
    } as never);
    const blocks: unknown[] = [];
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      value: (options: ScrollIntoViewOptions) => blocks.push(options?.block),
      configurable: true,
    });
    try {
      const w = (wrapper = await mountForm({}, {}, { action: "add", preset: "pagerduty" }));
      await w.find('[data-test="ai-toolset-refresh-tools"]').trigger("click");
      await settle();
      const clientId = w.find('[data-test="ai-toolset-client-id"]');
      expect(document.activeElement).toBe(clientId.find("input").element);
      expect(clientId.text()).toContain(en.aiToolset.oauth.clientIdRequired);
      expect(blocks).toEqual(["nearest"]);
    } finally {
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });
  it("keeps no draft of a preset form that was opened and left untouched", async () => {
    localStorage.clear();
    vi.mocked(aiToolsets.prebuilt).mockResolvedValue({
      data: { presets: [PAGERDUTY] },
    } as never);
    const w = (wrapper = await mountForm({}));
    await w.find('[data-test="ai-toolsets-add-pagerduty"]').trigger("click");
    // The click on Continue takes the draft baseline before the preset fills the form.
    await w.find('[data-test="ai-toolset-continue-btn"]').trigger("click");
    await settle();
    expect(w.find('[data-test="ai-toolset-mcp-url"] input').exists()).toBe(true);
    wrapper.unmount();
    wrapper = null;
    expect(Object.keys(localStorage).filter((key) => key.includes("draft"))).toEqual([]);
  });

  it("never offers the authorization-code fields on a custom MCP", async () => {
    const w = (wrapper = await mountForm({}, {}, MCP_CREATE));
    expect(w.find('[data-test="ai-toolset-oauth-connection"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-authorize-url"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-oauth"]').exists()).toBe(true);
    expect(aiToolsets.oauthRedirectUri).not.toHaveBeenCalled();
  });

  it("shows who a connected toolset acts as, with Reconnect and Disconnect", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: CODE } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    expect(connectedAs(w).text()).toBe("Connected as bot@example.com");
    expect(w.find('[data-test="ai-toolset-oauth-reconnect"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-toolset-oauth-disconnect"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-toolset-oauth-connect"]').exists()).toBe(false);
    expect(w.html()).not.toContain("***");
  });

  it("hides Connect, Reconnect and Disconnect from a caller who may only view the toolset", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: CODE } as never);
    const w = (wrapper = await mountForm({ mode: "view", editId: "ts_1" }));
    expect(connectedAs(w).text()).toBe("Connected as bot@example.com");
    expect(w.find('[data-test="ai-toolset-oauth-reconnect"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-oauth-disconnect"]').exists()).toBe(false);
    wrapper.unmount();

    vi.mocked(aiToolsets.get).mockResolvedValue({ data: NOT_CONNECTED } as never);
    const v = (wrapper = await mountForm({ mode: "view", editId: "ts_1" }));
    expect(v.find('[data-test="ai-toolset-oauth-not-connected"]').exists()).toBe(true);
    expect(v.find('[data-test="ai-toolset-oauth-connect"]').exists()).toBe(false);
  });

  it("names the Integrations permission after a 403 on Connect, not the app settings", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: NOT_CONNECTED } as never);
    const popup = { closed: false, close: vi.fn(), focus: vi.fn(), location: { href: "" } };
    vi.spyOn(window, "open").mockReturnValue(popup as never);
    vi.mocked(aiToolsets.oauthStart).mockRejectedValue({ response: { status: 403 } });
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await w.find('[data-test="ai-toolset-oauth-connect"]').trigger("click");
    await settle();
    expect(popup.close).toHaveBeenCalled();
    expect(w.find('[data-test="ai-toolset-form-error"]').text()).toContain(
      "Integrations permission",
    );
    expect(w.emitted("forbidden")).toHaveLength(1);
    expect(toast).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: en.aiToolset.oauth.startFailed }),
    );
  });

  it("names the Integrations permission after a 403 on Disconnect", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: CODE } as never);
    vi.mocked(aiToolsets.oauthDisconnect).mockRejectedValue({ response: { status: 403 } });
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await w.find('[data-test="ai-toolset-oauth-disconnect"]').trigger("click");
    await settle();
    expect(w.find('[data-test="ai-toolset-form-error"]').text()).toContain(
      "Integrations permission",
    );
    expect(w.emitted("forbidden")).toHaveLength(1);
    expect(toast).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: en.aiToolset.oauth.disconnectFailed }),
    );
  });

  it("keeps the connection through an edit: the save carries no server-owned field", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: CODE } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await editDescription(w);
    await save(w);
    expect(aiToolsets.update).toHaveBeenCalledTimes(1);
    const { data } = vi.mocked(aiToolsets.update).mock.calls[0][2] as { data: any };
    expect(data.auth).toEqual({
      type: "oauth_authorization_code",
      authorize_url: AUTHORIZE,
      token_url: "https://idp.example/oauth/token",
      client_id: "app-1",
      client_secret: "***",
    });
  });

  it("saves the stored extra params as they are, never as the mask", async () => {
    const auth = { ...CODE.data.auth, extra_params: { audience: "api" } };
    vi.mocked(aiToolsets.get).mockResolvedValue({
      data: { ...CODE, data: { ...CODE.data, auth } },
    } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await editDescription(w);
    await save(w);
    const { data } = vi.mocked(aiToolsets.update).mock.calls[0][2] as { data: any };
    expect(data.auth.extra_params).toEqual({ audience: "api" });
  });

  it("asks to reconnect when the vendor rejected the saved connection", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({
      data: { ...CODE, status: { state: "failing", since: 1, last_error: "reconnect required" } },
    } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    expect(w.find('[data-test="ai-toolset-oauth-reconnect-required"]').text()).toBe(
      en.aiToolset.oauth.reconnectRequired,
    );
  });

  it("asks to reconnect when the sign-in's own state says so", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({
      data: { ...CODE, status: { state: "ok", connection: "reconnect_required" } },
    } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    expect(w.find('[data-test="ai-toolset-oauth-reconnect-required"]').exists()).toBe(true);
  });

  it("shows the app-changed text and no Connected when the shared app changed", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({
      data: { ...CODE, status: { state: "failing", since: 1, connection: "app_changed" } },
    } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    expect(w.find('[data-test="ai-toolset-oauth-reconnect-required"]').text()).toBe(
      en.aiToolset.oauth.appChanged,
    );
    expect(w.find('[data-test="ai-toolset-oauth-connected-as"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-oauth-not-connected"]').exists()).toBe(true);
  });

  it("does not ask to reconnect from a stale health text once the sign-in is OK", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({
      data: {
        ...CODE,
        status: { state: "failing", since: 1, last_error: "reconnect required", connection: "ok" },
      },
    } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    expect(w.find('[data-test="ai-toolset-oauth-reconnect-required"]').exists()).toBe(false);
  });

  it("blocks Connect while changes are unsaved", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: NOT_CONNECTED } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    expect(w.find('[data-test="ai-toolset-oauth-connect"]').attributes("disabled")).toBeUndefined();
    await editDescription(w);
    expect(w.find('[data-test="ai-toolset-oauth-connect"]').attributes("disabled")).toBeDefined();
    expect(w.find('[data-test="ai-toolset-oauth-connect-blocked"]').text()).toBe(
      en.aiToolset.oauth.saveChangesFirst,
    );
  });

  it("connects through the popup and reloads the toolset", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValueOnce({ data: NOT_CONNECTED } as never);
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: CODE } as never);
    const popup = { closed: false, close: vi.fn(), focus: vi.fn(), location: { href: "" } };
    vi.spyOn(window, "open").mockReturnValue(popup as never);
    // The callback page answers on a same-origin channel; this stands in for its far end.
    const channels: { name: string; onmessage: ((event: MessageEvent) => void) | null }[] = [];
    const realChannel = globalThis.BroadcastChannel;
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        onmessage: ((event: MessageEvent) => void) | null = null;
        constructor(readonly name: string) {
          channels.push(this);
        }
        close() {}
      },
    );
    vi.mocked(aiToolsets.oauthStart).mockResolvedValue({
      data: { authorize_url: `${AUTHORIZE}?state=signed` },
    } as never);
    vi.mocked(aiToolsets.oauthExchange).mockResolvedValue({
      data: { connected_as: "bot@example.com" },
    } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await w.find('[data-test="ai-toolset-oauth-connect"]').trigger("click");
    await settle();
    expect(aiToolsets.oauthStart).toHaveBeenCalledWith("acme", "ts_1");
    expect(popup.location.href).toBe(`${AUTHORIZE}?state=signed`);

    expect(channels.map((c) => c.name)).toEqual(["o2-toolset-oauth"]);
    channels[0].onmessage?.(
      new MessageEvent("message", {
        data: { type: "o2-toolset-oauth", code: "temporary-code", state: "signed" },
      }),
    );
    await settle();
    vi.stubGlobal("BroadcastChannel", realChannel);
    expect(aiToolsets.oauthExchange).toHaveBeenCalledWith("acme", "ts_1", {
      code: "temporary-code",
      state: "signed",
    });
    expect(connectedAs(w).text()).toBe("Connected as bot@example.com");
  });

  it("disconnects in this region and reloads the toolset", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValueOnce({ data: CODE } as never);
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: NOT_CONNECTED } as never);
    vi.mocked(aiToolsets.oauthDisconnect).mockResolvedValue({ data: {} } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await w.find('[data-test="ai-toolset-oauth-disconnect"]').trigger("click");
    await settle();
    expect(aiToolsets.oauthDisconnect).toHaveBeenCalledWith("acme", "ts_1");
    expect(w.find('[data-test="ai-toolset-oauth-not-connected"]').exists()).toBe(true);
  });

  it("lists tools with the stored connection, never sending its auth", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: CODE } as never);
    vi.mocked(aiToolsets.discover).mockResolvedValue({ data: { tools: [] } } as never);
    wrapper = await mountForm({ editId: "ts_1" });
    const body = vi.mocked(aiToolsets.discover).mock.calls[0][1] as any;
    expect(body.id).toBe("ts_1");
    expect(body.overrides.auth).toBeUndefined();
  });

  it("keeps unsaved edits through a Connect reload, and blocks Disconnect while they exist", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: CODE } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await editDescription(w, "Typed while connected");
    expect(
      w.find('[data-test="ai-toolset-oauth-disconnect"]').attributes("disabled"),
    ).toBeDefined();
    expect(w.find('[data-test="ai-toolset-oauth-reconnect"]').attributes("disabled")).toBeDefined();
  });

  it("keeps text typed while the reload after Disconnect is still pending", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValueOnce({ data: CODE } as never);
    let release!: (value: unknown) => void;
    vi.mocked(aiToolsets.get).mockReturnValueOnce(
      new Promise((resolve) => (release = resolve)) as never,
    );
    vi.mocked(aiToolsets.oauthDisconnect).mockResolvedValue({ data: {} } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await w.find('[data-test="ai-toolset-oauth-disconnect"]').trigger("click");
    await settle();
    // The old state stays on screen until the reload lands, so its buttons stay off.
    expect(
      w.find('[data-test="ai-toolset-oauth-disconnect"]').attributes("disabled"),
    ).toBeDefined();
    await editDescription(w, "Typed during reload");
    release({ data: NOT_CONNECTED });
    await settle();
    expect(w.find('[data-test="ai-toolset-oauth-not-connected"]').exists()).toBe(true);
    expect(
      (w.find('[data-test="ai-toolset-description-input"] textarea').element as HTMLTextAreaElement)
        .value,
    ).toBe("Typed during reload");
  });

  it("saves edits kept through a reload against the version they were made on", async () => {
    vi.mocked(aiToolsets.get).mockResolvedValueOnce({ data: { ...CODE, updated_at: 10 } } as never);
    let release!: (value: unknown) => void;
    vi.mocked(aiToolsets.get).mockReturnValueOnce(
      new Promise((resolve) => (release = resolve)) as never,
    );
    vi.mocked(aiToolsets.oauthDisconnect).mockResolvedValue({ data: {} } as never);
    const w = (wrapper = await mountForm({ editId: "ts_1" }));
    await w.find('[data-test="ai-toolset-oauth-disconnect"]').trigger("click");
    await settle();
    await editDescription(w, "Typed during reload");
    release({ data: { ...NOT_CONNECTED, updated_at: 11, description: "Someone else's" } });
    await settle();
    await save(w);
    expect(vi.mocked(aiToolsets.update).mock.calls[0][2]).toHaveProperty("base_updated_at", 10);
  });
});
