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
import assistant from "@/services/assistant";
import assistantSettings from "@/services/assistant_settings";

import AutobotSettings from "./AutobotSettings.vue";
import { autobotSettingsUpdate, autobotSettingsValues } from "./AutobotSettings.schema";
import { ORG_SETTINGS, settingsHarness } from "./assistant/assistantSettings.test-helpers";
import { SAVE_BAR_SLOT_ID } from "./saveBarSlot";

const { toast, confirm } = vi.hoisted(() => ({ toast: vi.fn(), confirm: vi.fn() }));

vi.mock("@/composables/assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/assistant")>()),
  useAssistantCapability: () => fakeAssistant("available").handle,
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast }));
vi.mock("@/composables/useConfirmDialog", () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock("@/services/assistant_settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/assistant_settings")>();
  return { ...actual, default: { get: vi.fn(), update: vi.fn() } };
});
vi.mock("@/services/assistant", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/assistant")>();
  return { ...actual, default: { capabilities: vi.fn() } };
});

const sel = (id: string) => `[data-test="${id}"]`;

async function settle() {
  await flushPromises();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flushPromises();
}

async function mountPage(zoConfig: Record<string, unknown> = {}) {
  const slot = document.createElement("div");
  slot.id = SAVE_BAR_SLOT_ID;
  document.body.appendChild(slot);
  const h = settingsHarness(zoConfig);
  const w = mount(AutobotSettings, { global: { plugins: h.plugins }, attachTo: document.body });
  await settle();
  return w;
}

const saveButton = () =>
  document.querySelector<HTMLButtonElement>(sel("autobot-settings-save-bar-save"));

async function toggle(wrapper: Awaited<ReturnType<typeof mountPage>>, id: string) {
  const root = wrapper.find(sel(id));
  const control = root.find('[role="switch"]').exists() ? root.find('[role="switch"]') : root;
  await control.trigger("click");
  await settle();
}

async function submit(wrapper: Awaited<ReturnType<typeof mountPage>>) {
  await wrapper.find("form#autobot-settings-form").trigger("submit");
  await settle();
}

let wrapper: Awaited<ReturnType<typeof mountPage>> | null = null;

beforeEach(() => {
  vi.mocked(assistantSettings.get).mockResolvedValue({ ...ORG_SETTINGS, public_link_count: 0 });
  vi.mocked(assistantSettings.update).mockImplementation(async (_org, body) => ({
    ...ORG_SETTINGS,
    ...body,
  }));
  vi.mocked(assistant.capabilities).mockResolvedValue({
    policy_enforced: true,
    model_provider: "OpenAI",
    redaction_applied: true,
  } as never);
  confirm.mockResolvedValue(true);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("AutobotSettings", () => {
  it("shows the approval, sharing and data sections and nothing else", async () => {
    wrapper = await mountPage();
    for (const id of [
      "autobot-settings-policy-section",
      "autobot-settings-tier-row",
      "autobot-settings-org-sharing-row",
      "autobot-settings-public-sharing-row",
      "autobot-settings-data-section",
      "autobot-settings-data-level-row",
    ])
      expect(wrapper.find(sel(id)).exists(), id).toBe(true);
    expect(wrapper.text()).not.toMatch(/enabled for this organization|Usage|History|Activity/);
  });

  it("keeps Save disabled until a value changes", async () => {
    wrapper = await mountPage();
    expect(saveButton()?.disabled).toBe(true);
    await toggle(wrapper, "autobot-settings-org-sharing");
    expect(saveButton()?.disabled).toBe(false);
  });

  it("identifies the current action and model data defaults", async () => {
    wrapper = await mountPage();
    const mode = wrapper.get(sel("autobot-settings-tier-trigger"));
    expect(mode.attributes("data-test-selected-value")).toBe("act_with_approval");
    expect(mode.attributes("data-test-selected-label")).toBe("Ask for approval (default)");
    const data = wrapper.get(sel("autobot-settings-data-level-trigger"));
    expect(data.attributes("data-test-selected-value")).toBe("raw");
    expect(data.attributes("data-test-selected-label")).toBe("All accessible data (default)");
  });

  it("explains what the model can see at each data level before selection", async () => {
    wrapper = await mountPage();
    await wrapper
      .get(sel("autobot-settings-data-level-trigger"))
      .trigger("keydown", { key: "Enter" });
    await settle();

    const option = (value: string) =>
      document.querySelector(
        `${sel("autobot-settings-data-level-option")}[data-test-value="${value}"]`,
      );
    expect(option("schema")?.textContent).toContain("Stream and field names only.");
    expect(option("aggregates")?.textContent).toContain("Includes counts and percentiles.");
    expect(option("raw")?.textContent).toContain("Includes log rows and span attributes.");
  });

  it("writes only the changed key on top of a fresh read", async () => {
    wrapper = await mountPage();
    await toggle(wrapper, "autobot-settings-org-sharing");
    // Another admin lowered the tier after the page loaded; the save must not undo that.
    vi.mocked(assistantSettings.get).mockResolvedValueOnce({
      ...ORG_SETTINGS,
      permission_tier: "read",
    });
    await submit(wrapper);
    expect(assistantSettings.update).toHaveBeenCalledTimes(1);
    expect(assistantSettings.update).toHaveBeenCalledWith("acme", {
      ...ORG_SETTINGS,
      permission_tier: "read",
      org_sharing: false,
    });
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
    expect(saveButton()?.disabled).toBe(true);
  });

  it("asks before turning off public links that are in use", async () => {
    vi.mocked(assistantSettings.get).mockResolvedValue({ ...ORG_SETTINGS, public_link_count: 3 });
    confirm.mockResolvedValueOnce(false);
    wrapper = await mountPage();
    await toggle(wrapper, "autobot-settings-public-sharing");
    await submit(wrapper);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(assistantSettings.update).not.toHaveBeenCalled();
  });

  it("pins the tier and data level while the agent does not enforce the policy", async () => {
    vi.mocked(assistant.capabilities).mockResolvedValue({ policy_enforced: false } as never);
    wrapper = await mountPage();
    expect(wrapper.find(sel("autobot-settings-tier-row")).text()).toContain(
      "until the agent is updated",
    );
    expect(wrapper.find(sel("autobot-settings-data-level-row")).text()).toContain(
      "until the agent is updated",
    );
  });

  it("shows public links off when the deployment disables them", async () => {
    wrapper = await mountPage({ public_ai_chat_enabled: false });
    const row = wrapper.get(sel("autobot-settings-public-sharing-row"));
    expect(row.text()).toContain("Public links are off for this deployment.");
    expect(row.text()).not.toContain("ZO_PUBLIC_AI_CHAT_ENABLED");
  });

  it("says so when the server has no org settings", async () => {
    vi.mocked(assistantSettings.get).mockResolvedValue(null);
    wrapper = await mountPage();
    expect(wrapper.find(sel("autobot-settings-unsupported")).exists()).toBe(true);
    expect(wrapper.find("form#autobot-settings-form").exists()).toBe(false);
  });
});

describe("autobotSettingsUpdate", () => {
  const open = { policy: false, publicLinks: false };

  it("returns only the keys that differ from the loaded values", () => {
    const base = autobotSettingsValues(ORG_SETTINGS, open);
    expect(autobotSettingsUpdate({ ...base, data_sharing_level: "schema" }, base, open)).toEqual({
      data_sharing_level: "schema",
    });
    expect(autobotSettingsUpdate(base, base, open)).toEqual({});
  });

  it("never writes a locked control", () => {
    const locks = { policy: true, publicLinks: true };
    const base = autobotSettingsValues(ORG_SETTINGS, locks);
    expect(
      autobotSettingsUpdate(
        { ...base, permission_tier: "read", data_sharing_level: "schema", public_sharing: true },
        { ...base, public_sharing: false },
        locks,
      ),
    ).toEqual({});
  });
});
