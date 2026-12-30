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

import { fakeAssistant } from "@/components/ai-assistant/__tests__/fakeAssistant";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import aiToolsets from "@/services/ai_toolsets";
import assistant from "@/services/assistant";
import assistantSettings from "@/services/assistant_settings";

import { readEditorDraft, writeEditorDraft } from "@/utils/drafts/editorDraftStore";

import AiToolsets from "../AiToolsets.vue";
import ToolsetsTab from "./ToolsetsTab.vue";
import { pushToolsetForm } from "./toolsetFormHistory";
import { settingsHarness } from "./assistantSettings.test-helpers";
import en from "@/locales/languages/en-US.json";

const { fake, toast, confirm, viewport } = vi.hoisted(() => ({
  viewport: { mdUp: true },
  fake: {
    current: null as ReturnType<
      typeof import("@/components/ai-assistant/__tests__/fakeAssistant").fakeAssistant
    > | null,
  },
  toast: vi.fn(),
  confirm: vi.fn(),
}));

vi.mock("@/composables/assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/assistant")>()),
  useAssistantCapability: () => fake.current!.handle,
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast }));
vi.mock("@/composables/useBreakpoint", async (importOriginal) => {
  const { computed } = await import("vue");
  const actual = await importOriginal<typeof import("@/composables/useBreakpoint")>();
  return {
    ...actual,
    default: () => ({ ...actual.default(), mdUp: computed(() => viewport.mdUp) }),
  };
});
vi.mock("@/composables/useConfirmDialog", () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock("@/components/CodeQueryEditor.vue", () => ({ default: { render: () => null } }));
vi.mock("@/services/ai_toolsets", () => ({
  default: {
    list: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    prebuilt: vi.fn(),
  },
}));
vi.mock("@/services/assistant_settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/assistant_settings")>();
  return { ...actual, default: { setToolsetEnabled: vi.fn(), testToolset: vi.fn() } };
});
vi.mock("@/services/assistant", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/assistant")>();
  return { ...actual, default: { capabilities: vi.fn(), testCapabilities: vi.fn() } };
});

const ROWS = [
  { id: "1", name: "pagerduty", kind: "mcp", description: "Pages people" },
  { id: "2", name: "My_Tool", kind: "skill" },
  { id: "3", name: "my-tool", kind: "generic" },
];

async function settle() {
  await flushPromises();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flushPromises();
}

async function mountTab(rows: unknown[] = ROWS, zoConfig: Record<string, unknown> = {}) {
  vi.mocked(aiToolsets.list).mockResolvedValue({ data: { toolsets: rows } } as never);
  const h = settingsHarness(zoConfig);
  await h.router.push("/settings/ai_toolsets");
  const w = mount(ToolsetsTab, { global: { plugins: h.plugins }, attachTo: document.body });
  await settle();
  // OTable holds its loading state for a moment, so the rows land a few ticks after the data.
  if (rows.length)
    await vi.waitFor(() => expect(w.find('[data-test="o2-table-row-0"]').exists()).toBe(true));
  return { w, router: h.router };
}

let wrapper: ReturnType<typeof mount> | null = null;

// An action past the first two sits in the row's More menu; its hidden proxy runs it.
const menuAction = (w: ReturnType<typeof mount>, id: string) =>
  w.find(`[data-row-action-proxy][data-row-action="${id}"]`);

beforeEach(() => {
  fake.current = fakeAssistant("available");
  vi.mocked(assistant.capabilities).mockResolvedValue({ health: { status: "ok" } });
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("ToolsetsTab", () => {
  it.each(["ai_toolsets", "ai_assistant"])(
    "skips the list request while %s is license-locked",
    async (key) => {
      const { w } = await mountTab([], { features: { [key]: "locked" } });
      wrapper = w;
      expect(aiToolsets.list).not.toHaveBeenCalled();
      expect(w.find('[data-test="settings-assistant-toolsets-table"]').exists()).toBe(true);
    },
  );

  it("loads the list when both licenses are on", async () => {
    const { w } = await mountTab(ROWS, { features: { ai_toolsets: "enabled" } });
    wrapper = w;
    // The list, then the update and delete grants.
    expect(aiToolsets.list).toHaveBeenCalledTimes(3);
    expect(aiToolsets.list).toHaveBeenCalledWith("acme", { limit: 100000 });
  });

  it("hides the health columns and says why on a server without them", async () => {
    const { w } = await mountTab();
    wrapper = w;
    expect(w.find('[data-test="ai-toolsets-health-unsupported"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-toolset-pagerduty-enabled"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-pagerduty-test"]').exists()).toBe(false);
  });

  it("shows an empty list at the size every Settings list uses", async () => {
    const { w } = await mountTab([], { features: { ai_toolsets: "enabled" } });
    wrapper = w;
    await vi.waitFor(() => expect(w.findComponent(OEmptyState).exists()).toBe(true));
    expect(w.getComponent(OEmptyState).props()).toMatchObject({
      size: "hero",
      preset: "no-ai-toolsets",
    });
  });

  it("keeps the footer to the pager, like every other list", async () => {
    const { w } = await mountTab([{ ...ROWS[0], enabled: true, status: { state: "ok" } }]);
    wrapper = w;
    expect(w.find('[data-test="ai-toolsets-health-unsupported"]').exists()).toBe(false);
    expect(w.text()).not.toContain(`Used by ${en.brand.autobot}`);
    expect(w.find('[data-test="settings-assistant-mcp-link"]').exists()).toBe(false);
  });

  it("shows the on/off state in Status and switches it from a row action, not a column", async () => {
    vi.mocked(assistantSettings.setToolsetEnabled).mockResolvedValue(undefined as never);
    const { w } = await mountTab([
      { ...ROWS[0], enabled: false, status: { state: "ok" }, last_used_at: 1 },
    ]);
    wrapper = w;
    expect(w.find('[data-test="o2-table-th-enabled"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-pagerduty-status"]').text()).toBe("Disabled");
    const button = w.get('[data-test="ai-toolset-pagerduty-enabled"]');
    expect(button.attributes("aria-label")).toBe("Enable");
    expect(button.attributes("data-row-action")).toBe("resume");
    await button.trigger("click");
    await settle();
    expect(assistantSettings.setToolsetEnabled).toHaveBeenCalledWith("acme", "1", true);
    expect(w.get('[data-test="ai-toolset-pagerduty-enabled"]').attributes("aria-label")).toBe(
      "Disable",
    );
  });

  it("marks only the row the server flags for a rename", async () => {
    const { w } = await mountTab([
      ROWS[0],
      ROWS[1],
      { ...ROWS[2], rename_needed: true, agent_name: "my-tool-type-1" },
    ]);
    wrapper = w;
    expect(w.find('[data-test="ai-toolset-My_Tool-clash"]').exists()).toBe(false);
    expect(w.findAll('[data-test="ai-toolset-my-tool-clash"]')).toHaveLength(1);
    expect(w.get('[data-test="ai-toolset-my-tool-clash"]').text()).toBe("Name collision");
    expect(w.find('[data-test="ai-toolset-pagerduty-clash"]').exists()).toBe(false);
  });

  it("rolls the toggle back and toasts when enabling fails", async () => {
    vi.mocked(assistantSettings.setToolsetEnabled).mockRejectedValue(new Error("boom"));
    const { w } = await mountTab([
      { ...ROWS[0], enabled: true, status: { state: "ok" }, last_used_at: 1 },
    ]);
    wrapper = w;
    const button = w.get('[data-test="ai-toolset-pagerduty-enabled"]');
    expect(button.attributes("aria-label")).toBe("Disable");
    await button.trigger("click");
    await settle();
    expect(assistantSettings.setToolsetEnabled).toHaveBeenCalledWith("acme", "1", false);
    expect(w.get('[data-test="ai-toolset-pagerduty-enabled"]').attributes("aria-label")).toBe(
      "Disable",
    );
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
  });

  it("shows a test result in the row and announces it once", async () => {
    vi.mocked(assistantSettings.testToolset).mockResolvedValue({ ok: true, duration_ms: 180 });
    const { w } = await mountTab([{ ...ROWS[0], enabled: true, status: { state: "never_used" } }]);
    wrapper = w;
    expect(w.find('[data-test="ai-toolsets-row-more-actions"]').exists()).toBe(true);
    await menuAction(w, "test").trigger("click");
    await settle();
    expect(w.find('[data-test="ai-toolset-status"]').text()).toContain("OK · 180 ms");
    expect(w.find('[data-test="ai-toolsets-announce"]').text()).toBe(
      "Test passed for pagerduty in 180 ms",
    );
  });

  it("deletes only after the confirm and the server agree", async () => {
    confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    vi.mocked(aiToolsets.delete).mockResolvedValue({} as never);
    const { w } = await mountTab();
    wrapper = w;
    await w.find('[data-test="ai-toolset-pagerduty-delete"]').trigger("click");
    await settle();
    expect(aiToolsets.delete).not.toHaveBeenCalled();
    await w.find('[data-test="ai-toolset-pagerduty-delete"]').trigger("click");
    await settle();
    expect(confirm).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Delete pagerduty?", focusCancel: true }),
    );
    expect(aiToolsets.delete).toHaveBeenCalledWith("acme", "1");
  });

  it("marks the Add button and a row that hold a draft, and drops a deleted toolset's draft", async () => {
    const scope = { kind: "ai_toolset" as const, org: "acme", userEmail: "" };
    localStorage.clear();
    writeEditorDraft({ ...scope, entityId: null }, { data: { name: "new_one" } });
    writeEditorDraft({ ...scope, entityId: "1" }, { data: { name: "pagerduty" } });
    confirm.mockResolvedValue(true);
    vi.mocked(aiToolsets.delete).mockResolvedValue({} as never);
    const { w } = await mountTab();
    wrapper = w;
    const add = w.get('[data-test="ai-toolsets-add-btn"]');
    expect(add.find('[data-test="ai-toolsets-add-draft-dot"]').exists()).toBe(true);
    expect(add.attributes("aria-label")).toBe("New integration · unsaved draft");
    expect(w.find('[data-test="ai-toolsets-pagerduty-draft-dot"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-toolsets-my-tool-draft-dot"]').exists()).toBe(false);
    await w.find('[data-test="ai-toolset-pagerduty-delete"]').trigger("click");
    await settle();
    expect(readEditorDraft({ ...scope, entityId: "1" })).toBeNull();
    expect(readEditorDraft({ ...scope, entityId: null })).not.toBeNull();
  });

  it("filters by the displayed kind label", async () => {
    const { w } = await mountTab();
    wrapper = w;
    await w.find('[data-test="ai-toolsets-search"] input').setValue("MCP server");
    await settle();
    expect(w.text()).toContain("pagerduty");
    expect(w.text()).not.toContain("My_Tool");
  });

  it("hides Add, but keeps a granted toolset editable, when the caller may not create one", async () => {
    const row = { ...ROWS[0], enabled: true, status: { state: "ok" } };
    vi.mocked(aiToolsets.list).mockResolvedValue({
      data: { toolsets: [row], can_create: false },
    } as never);
    const h = settingsHarness({});
    await h.router.push("/settings/ai_toolsets");
    const w = mount(ToolsetsTab, { global: { plugins: h.plugins }, attachTo: document.body });
    wrapper = w;
    await settle();
    await vi.waitFor(() => expect(w.find('[data-test="o2-table-row-0"]').exists()).toBe(true));
    expect(w.find('[data-test="ai-toolsets-add-btn"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-pagerduty-edit"]').exists()).toBe(true);
    expect(menuAction(w, "delete").exists()).toBe(true);
    expect(w.find('[data-test="o2-table-th-actions"]').exists()).toBe(true);
  });

  async function mountWithGrants(
    grants: { update: unknown[]; delete: unknown[]; canCreate?: boolean },
    url = "/settings/ai_toolsets",
  ) {
    const row = { ...ROWS[0], enabled: true, status: { state: "ok" } };
    vi.mocked(aiToolsets.list).mockImplementation(async (_org, params) => {
      const p = params?.permission;
      const toolsets = p === "update" ? grants.update : p === "delete" ? grants.delete : [row];
      return { data: { toolsets, can_create: grants.canCreate ?? false } } as never;
    });
    const h = settingsHarness({});
    await h.router.push(url);
    const w = mount(ToolsetsTab, { global: { plugins: h.plugins }, attachTo: document.body });
    await settle();
    await vi.waitFor(() => expect(w.find('[data-test="o2-table-row-0"]').exists()).toBe(true));
    return { w, router: h.router, row };
  }

  it("shows a viewer no Edit or Delete and drops an edit link, so nothing is discovered", async () => {
    const { w, router } = await mountWithGrants(
      { update: [], delete: [] },
      "/settings/ai_toolsets?action=edit&id=1",
    );
    wrapper = w;
    for (const permission of ["update", "delete"])
      expect(aiToolsets.list).toHaveBeenCalledWith(expect.anything(), {
        limit: 100000,
        permission,
      });
    expect(w.find('[data-test="ai-toolset-pagerduty-edit"]').exists()).toBe(false);
    expect(menuAction(w, "delete").exists()).toBe(false);
    expect(w.find('[data-test="o2-table-th-actions"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-form"]').exists()).toBe(false);
    expect(aiToolsets.get).not.toHaveBeenCalled();
    expect(router.currentRoute.value.query).toEqual({});
  });

  it("opens a toolset the caller may only see read-only from its name", async () => {
    const { w, router, row } = await mountWithGrants({ update: [], delete: [] });
    wrapper = w;
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: row } as never);
    const name = w.get('[data-test="ai-toolset-pagerduty-name"]');
    expect(name.element.tagName).toBe("BUTTON");
    await name.trigger("click");
    await settle();
    expect(router.currentRoute.value.query).toMatchObject({ action: "view", id: "1" });
    await vi.waitFor(() =>
      expect(w.find('[data-test="ai-toolset-view-close-btn"]').exists()).toBe(true),
    );
    expect(w.find('[data-test="ai-toolset-save-btn"]').exists()).toBe(false);
  });

  it("offers Edit, toggle and Test from the update list only", async () => {
    const { w, row } = await mountWithGrants({ update: [ROWS[0]], delete: [] });
    wrapper = w;
    expect(row.id).toBe("1");
    expect(w.find('[data-test="ai-toolset-pagerduty-edit"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-toolset-pagerduty-enabled"]').exists()).toBe(true);
    expect(
      w.find('[data-test="ai-toolset-pagerduty-test"]').exists() || menuAction(w, "test").exists(),
    ).toBe(true);
    expect(w.find('[data-test="ai-toolset-pagerduty-delete"]').exists()).toBe(false);
    expect(menuAction(w, "delete").exists()).toBe(false);
  });

  it("offers Delete from the delete list only", async () => {
    const { w } = await mountWithGrants({ update: [], delete: [ROWS[0]] });
    wrapper = w;
    expect(w.find('[data-test="ai-toolset-pagerduty-edit"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-pagerduty-enabled"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-pagerduty-delete"]').exists()).toBe(true);
    expect(w.find('[data-test="o2-table-th-actions"]').exists()).toBe(true);
  });

  it("shows Add from can_create alone, even with no toolset to edit", async () => {
    const { w } = await mountWithGrants({ update: [], delete: [], canCreate: true });
    wrapper = w;
    expect(w.find('[data-test="ai-toolsets-add-btn"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-toolset-pagerduty-edit"]').exists()).toBe(false);
  });

  it("drops a create link the caller may not use, so the page never titles a missing form", async () => {
    vi.mocked(aiToolsets.list).mockResolvedValue({
      data: { toolsets: ROWS, can_create: false },
    } as never);
    const h = settingsHarness({});
    await h.router.push("/settings/ai_toolsets?action=add&kind=mcp");
    const w = mount(ToolsetsTab, { global: { plugins: h.plugins }, attachTo: document.body });
    wrapper = w;
    await settle();
    await vi.waitFor(() => expect(h.router.currentRoute.value.query).toEqual({}));
    expect(w.find('[data-test="ai-toolset-form"]').exists()).toBe(false);
  });

  it("leaves editing to the server's Integrations permission, then turns read-only on a 403", async () => {
    fake.current = fakeAssistant("available", { isAdmin: false });
    vi.mocked(assistantSettings.setToolsetEnabled).mockRejectedValue({ response: { status: 403 } });
    const { w, router } = await mountTab([{ ...ROWS[0], enabled: true, status: { state: "ok" } }]);
    wrapper = w;
    expect(w.find('[data-test="ai-toolsets-add-btn"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-toolsets-view-only"]').exists()).toBe(false);
    await w.find('[data-test="ai-toolset-pagerduty-enabled"]').trigger("click");
    await settle();
    expect(toast).not.toHaveBeenCalled();
    expect(w.find('[data-test="ai-toolsets-view-only"]').text()).toBe(
      "View only. Editing needs the Integrations permission.",
    );
    expect(w.find('[data-test="ai-toolsets-add-btn"]').exists()).toBe(false);
    expect(w.find('[data-test="o2-table-row-actions"]').exists()).toBe(false);
    const name = w.get('[data-test="ai-toolset-pagerduty-name"]');
    await name.trigger("click");
    await settle();
    expect(router.currentRoute.value.query).toMatchObject({ action: "view", id: "1" });
  });

  it("opens the edit form from the toolset name, as the Edit row action does", async () => {
    const { w, router } = await mountTab();
    wrapper = w;
    const name = w.get('[data-test="ai-toolset-pagerduty-name"]');
    expect(name.element.tagName).toBe("BUTTON");
    await name.trigger("click");
    await settle();
    expect(router.currentRoute.value.query).toMatchObject({ action: "edit", id: ROWS[0].id });
  });

  it("names the icon-only refresh button on a phone and keeps the kind tag neutral", async () => {
    viewport.mdUp = false;
    const { w } = await mountTab();
    viewport.mdUp = true;
    wrapper = w;
    expect(w.find('[data-test="ai-toolsets-list-refresh-btn"]').attributes("aria-label")).toBe(
      "Refresh list",
    );
    expect(w.find('[data-test="o2-table-row-0"]').html()).not.toMatch(/primary-soft|success-soft/);
  });

  it("keeps the refresh button's own name above a phone, so the tooltip time never names it", async () => {
    const { w } = await mountTab();
    wrapper = w;
    expect(w.find('[data-test="ai-toolsets-list-refresh-btn"]').attributes("aria-label")).toMatch(
      /^Refresh(, last refreshed .+)?$/,
    );
  });

  it("announces a failed test without a dangling cause", async () => {
    vi.mocked(assistantSettings.testToolset).mockResolvedValue({ ok: false });
    const { w } = await mountTab([{ ...ROWS[0], enabled: true, status: { state: "ok" } }]);
    wrapper = w;
    await menuAction(w, "test").trigger("click");
    await settle();
    expect(w.find('[data-test="ai-toolsets-announce"]').text()).toBe("Test failed for pagerduty");
    expect(w.find('[data-test="ai-toolset-status"]').text()).toContain("Failing since just now");
    expect(w.find('[data-test="ai-toolset-status"]').text()).not.toContain("·");
  });

  it("waits for capabilities before it opens the form, so secret rows match the server", async () => {
    let answer: (value: unknown) => void = () => {};
    vi.mocked(assistant.capabilities).mockImplementation(
      () => new Promise((resolve) => (answer = resolve)) as never,
    );
    vi.mocked(aiToolsets.list).mockResolvedValue({ data: { toolsets: ROWS } } as never);
    vi.mocked(aiToolsets.get).mockResolvedValue({
      data: { ...ROWS[0], data: { url: "https://x", headers: { Authorization: "***" } } },
    } as never);
    const h = settingsHarness();
    await h.router.push("/settings/ai_toolsets?action=edit&id=1");
    const w = (wrapper = mount(ToolsetsTab, {
      global: { plugins: h.plugins },
      attachTo: document.body,
    }));
    await settle();
    expect(w.find('[data-test="ai-toolset-form-capabilities-loading"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-toolset-form"]').exists()).toBe(false);
    answer({ health: { status: "ok" }, toolset_secret_merge: true });
    await settle();
    await vi.waitFor(() =>
      expect(w.find('[data-test="ai-toolset-header-0-unchanged"]').exists()).toBe(true),
    );
  });

  it("opens the form in place from the add query", async () => {
    const { w, router } = await mountTab();
    wrapper = w;
    await w.find('[data-test="ai-toolsets-add-btn"]').trigger("click");
    await settle();
    expect(router.currentRoute.value.query.action).toBe("add");
    expect(w.find('[data-test="ai-toolset-form"]').exists()).toBe(true);
  });

  it("pops every form step on close, so browser Back never reopens the form", async () => {
    vi.mocked(aiToolsets.prebuilt).mockResolvedValue({ data: { presets: [] } } as never);
    const { w, router } = await mountTab();
    wrapper = w;
    await w.find('[data-test="ai-toolsets-add-btn"]').trigger("click");
    await settle();
    await pushToolsetForm(router, { action: "add", kind: "mcp" });
    await settle();
    await w.get('[data-test="ai-toolset-cancel-btn"]').trigger("click");
    await settle();
    expect(router.currentRoute.value.query).toEqual({});

    router.back();
    await settle();
    expect(router.currentRoute.value.query.action).toBeUndefined();
  });

  it("replaces a form opened by URL with the list, after popping its later steps", async () => {
    vi.mocked(aiToolsets.prebuilt).mockResolvedValue({ data: { presets: [] } } as never);
    const { w, router } = await mountTab();
    wrapper = w;
    await router.push({ query: { action: "add" } });
    await settle();
    await pushToolsetForm(router, { action: "add", kind: "mcp" });
    await settle();
    await w.get('[data-test="ai-toolset-cancel-btn"]').trigger("click");
    await settle();
    expect(router.currentRoute.value.query).toEqual({});

    router.back();
    await settle();
    expect(router.currentRoute.value.query.action).toBeUndefined();
  });

  it("closes the form with its type step's query too", async () => {
    vi.mocked(aiToolsets.prebuilt).mockResolvedValue({ data: { presets: [] } } as never);
    const { w, router } = await mountTab();
    wrapper = w;
    await router.push({ query: { action: "add", kind: "mcp" } });
    await settle();
    await w.get('[data-test="ai-toolset-cancel-btn"]').trigger("click");
    await settle();
    expect(router.currentRoute.value.query).toEqual({});
    expect(w.find('[data-test="ai-toolset-form"]').exists()).toBe(false);
  });
});

describe("AiToolsets page opened on an edit link", () => {
  it("waits for the edit grants without mounting the list, so the form opens cleanly", async () => {
    let grant: (value: unknown) => void = () => {};
    vi.mocked(aiToolsets.list).mockImplementation(((_org: string, params: any) =>
      params?.permission === "update"
        ? new Promise((resolve) => (grant = resolve))
        : Promise.resolve({ data: { toolsets: ROWS } })) as never);
    vi.mocked(aiToolsets.get).mockResolvedValue({ data: { ...ROWS[0], data: {} } } as never);
    const errors: unknown[] = [];
    const h = settingsHarness();
    await h.router.push("/settings/ai_toolsets?action=edit&id=1");
    const w = (wrapper = mount(AiToolsets, {
      global: { plugins: h.plugins, config: { errorHandler: (err) => void errors.push(err) } },
      attachTo: document.body,
    }));
    await settle();
    expect(w.find('[data-test="settings-assistant-toolsets-tab"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-form-capabilities-loading"]').exists()).toBe(true);

    grant({ data: { toolsets: ROWS } });
    await settle();
    await vi.waitFor(() => expect(w.find('[data-test="ai-toolset-form"]').exists()).toBe(true));
    expect(errors).toEqual([]);
    expect(h.router.currentRoute.value.query).toEqual({ action: "edit", id: "1" });
  });
  it("drops an edit link the caller can't use and still shows the list's Add button", async () => {
    vi.mocked(aiToolsets.list).mockImplementation(((_org: string, params: any) =>
      Promise.resolve({
        data: { toolsets: params?.permission ? [] : ROWS, can_create: true },
      })) as never);
    const errors: unknown[] = [];
    const h = settingsHarness();
    await h.router.push("/settings/ai_toolsets?action=edit&id=1");
    const w = (wrapper = mount(AiToolsets, {
      global: { plugins: h.plugins, config: { errorHandler: (err) => void errors.push(err) } },
      attachTo: document.body,
    }));
    await settle();
    await vi.waitFor(() => expect(h.router.currentRoute.value.query).toEqual({}));
    await settle();
    expect(document.querySelector('[data-test="ai-toolsets-add-btn"]')).not.toBeNull();
    w.unmount();
    wrapper = null;
    expect(errors).toEqual([]);
  });
});
