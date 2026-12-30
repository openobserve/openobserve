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
import en from "@/locales/languages/en-US.json";
import aiToolsets from "@/services/ai_toolsets";
import { copyToClipboard } from "@/utils/clipboard";

import { settingsHarness } from "./assistantSettings.test-helpers";
import SharedOAuthAppsTab from "./SharedOAuthAppsTab.vue";

const { fake, toast, confirm } = vi.hoisted(() => ({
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
vi.mock("@/composables/useConfirmDialog", () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock("@/utils/clipboard", () => ({ copyToClipboard: vi.fn() }));
vi.mock("@/services/ai_toolsets", () => ({
  default: {
    sharedApps: vi.fn(),
    saveSharedApp: vi.fn(),
    deleteSharedApp: vi.fn(),
    setSharedAppsSettings: vi.fn(),
    oauthRedirectUri: vi.fn(),
  },
}));

const SLACK_DEFAULTS = {
  authorize_url: "https://slack.com/oauth/v2_user/authorize",
  token_url: "https://slack.com/api/oauth.v2.user.access",
  scope: "search:read.public",
};
const SLACK = { preset_id: "slack", label: "Slack", configured: false, ...SLACK_DEFAULTS };
const PAGERDUTY = {
  preset_id: "pagerduty",
  label: "PagerDuty",
  configured: true,
  client_id: "pd-client",
  client_secret: "***",
  authorize_url: "https://app.pagerduty.com/global/oauth/authorize",
  token_url: "https://app.pagerduty.com/global/oauth/token",
  scope: "incidents.read",
};

let wrapper: ReturnType<typeof mount> | null = null;

async function mountTab(zoConfig: Record<string, unknown> = { meta_org: "acme" }) {
  const h = settingsHarness(zoConfig);
  const w = mount(SharedOAuthAppsTab, { global: { plugins: h.plugins }, attachTo: document.body });
  await flushPromises();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flushPromises();
  return w;
}

const field = (w: ReturnType<typeof mount>, test: string) => w.find(`[data-test="${test}"] input`);

beforeEach(() => {
  fake.current = fakeAssistant("available");
  vi.mocked(aiToolsets.sharedApps).mockResolvedValue({
    data: { allow_org_override: true, apps: [SLACK, PAGERDUTY] },
  } as never);
  vi.mocked(aiToolsets.oauthRedirectUri).mockResolvedValue({
    data: { redirect_uri: "https://o2.example/web/ai/toolsets/oauth/callback" },
  } as never);
  vi.mocked(aiToolsets.saveSharedApp).mockResolvedValue({ data: PAGERDUTY } as never);
  vi.mocked(aiToolsets.deleteSharedApp).mockResolvedValue({ data: {} } as never);
  vi.mocked(aiToolsets.setSharedAppsSettings).mockResolvedValue({
    data: { allow_org_override: false },
  } as never);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SharedOAuthAppsTab", () => {
  it("lists every shareable preset, configured or not", async () => {
    const w = (wrapper = await mountTab());
    expect(w.find('[data-test="ai-shared-app-slack-status"]').text()).toBe(
      en.aiToolset.sharedApps.notConfigured,
    );
    expect(w.find('[data-test="ai-shared-app-pagerduty-status"]').text()).toBe(
      en.aiToolset.sharedApps.configured,
    );
    expect(w.find('[data-test="ai-shared-app-slack-delete"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-shared-app-pagerduty-delete"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-shared-app-slack"] img').exists()).toBe(true);
  });

  it("words the override switch for every listed vendor at its default address", async () => {
    const w = (wrapper = await mountTab());
    const hint = en.aiToolset.sharedApps.allowOverrideHint;
    expect(hint).toContain("any vendor listed here at its default address");
    expect(hint).toContain("even before that vendor's app is set up");
    expect(hint).toContain("A custom address may still use its own app");
    expect(hint).toContain("Connected integrations keep working");
    expect(w.text()).toContain(hint);
  });

  it("shows this region's redirect URI with a copy button and the per-region note", async () => {
    const w = (wrapper = await mountTab());
    expect(field(w, "ai-shared-apps-redirect-uri").element).toHaveProperty(
      "value",
      "https://o2.example/web/ai/toolsets/oauth/callback",
    );
    await w.find('[data-test="ai-shared-apps-redirect-uri-copy"]').trigger("click");
    expect(copyToClipboard).toHaveBeenCalledWith(
      "https://o2.example/web/ai/toolsets/oauth/callback",
      expect.anything(),
    );
    expect(w.find('[data-test="ai-shared-apps-region-note"]').text()).toBe(
      en.aiToolset.sharedApps.regionNote,
    );
  });

  it("prefills an unconfigured app from the preset defaults", async () => {
    const w = (wrapper = await mountTab());
    await w.find('[data-test="ai-shared-app-slack-edit"]').trigger("click");
    expect((field(w, "ai-shared-app-client-id").element as HTMLInputElement).value).toBe("");
    expect((field(w, "ai-shared-app-authorize-url").element as HTMLInputElement).value).toBe(
      SLACK_DEFAULTS.authorize_url,
    );
    expect((field(w, "ai-shared-app-token-url").element as HTMLInputElement).value).toBe(
      SLACK_DEFAULTS.token_url,
    );
    expect((field(w, "ai-shared-app-scope").element as HTMLInputElement).value).toBe(
      SLACK_DEFAULTS.scope,
    );
  });

  it("saves a new app with the typed secret", async () => {
    const w = (wrapper = await mountTab());
    await w.find('[data-test="ai-shared-app-slack-edit"]').trigger("click");
    await field(w, "ai-shared-app-client-id").setValue(" slack-id ");
    await field(w, "ai-shared-app-client-secret").setValue("s3cret");
    await w.find("form").trigger("submit");
    await flushPromises();
    expect(aiToolsets.saveSharedApp).toHaveBeenCalledWith("acme", "slack", {
      client_id: "slack-id",
      client_secret: "s3cret",
      ...SLACK_DEFAULTS,
    });
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
    expect(w.find("form").exists()).toBe(false);
  });

  it("keeps the stored secret by sending *** back untouched", async () => {
    const w = (wrapper = await mountTab());
    await w.find('[data-test="ai-shared-app-pagerduty-edit"]').trigger("click");
    expect((field(w, "ai-shared-app-client-secret").element as HTMLInputElement).value).toBe("***");
    await field(w, "ai-shared-app-scope").setValue("incidents.read services.read");
    await w.find("form").trigger("submit");
    await flushPromises();
    expect(aiToolsets.saveSharedApp).toHaveBeenCalledWith(
      "acme",
      "pagerduty",
      expect.objectContaining({
        client_id: "pd-client",
        client_secret: "***",
        scope: "incidents.read services.read",
      }),
    );
  });

  it("edits and saves an app the server lists without a scope", async () => {
    const { scope: _scope, ...noScope } = PAGERDUTY;
    vi.mocked(aiToolsets.sharedApps).mockResolvedValue({
      data: { allow_org_override: true, apps: [noScope] },
    } as never);
    const w = (wrapper = await mountTab());
    await w.find('[data-test="ai-shared-app-pagerduty-edit"]').trigger("click");
    expect((field(w, "ai-shared-app-scope").element as HTMLInputElement).value).toBe("");
    await w.find("form").trigger("submit");
    await flushPromises();
    expect(aiToolsets.saveSharedApp).toHaveBeenCalledWith(
      "acme",
      "pagerduty",
      expect.objectContaining({ client_id: "pd-client", client_secret: "***", scope: "" }),
    );
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
  });

  it("refuses an empty id or secret and a non-https URL, without a request", async () => {
    const w = (wrapper = await mountTab());
    await w.find('[data-test="ai-shared-app-slack-edit"]').trigger("click");
    await field(w, "ai-shared-app-token-url").setValue("http://slack.example/token");
    await w.find("form").trigger("submit");
    await flushPromises();
    expect(aiToolsets.saveSharedApp).not.toHaveBeenCalled();
    expect(w.text()).toContain(en.aiToolset.oauth.clientIdRequired);
    expect(w.text()).toContain(en.aiToolset.clientSecretRequired);
    expect(w.text()).toContain(en.aiToolset.tokenUrlHttps);
  });

  it("refuses to save over a change made after Edit, without a request", async () => {
    const w = (wrapper = await mountTab());
    await w.find('[data-test="ai-shared-app-pagerduty-edit"]').trigger("click");
    vi.mocked(aiToolsets.sharedApps).mockResolvedValue({
      data: { allow_org_override: true, apps: [SLACK, { ...PAGERDUTY, scope: "services.read" }] },
    } as never);
    await w.find("form").trigger("submit");
    await flushPromises();
    expect(aiToolsets.saveSharedApp).not.toHaveBeenCalled();
    expect(w.find('[data-test="ai-shared-app-save-error"]').text()).toContain(
      en.aiToolset.sharedApps.changedSinceEdit,
    );
    expect(w.find("form").exists()).toBe(true);
  });

  it("shows the server's message when a save is refused, and keeps the form open", async () => {
    vi.mocked(aiToolsets.saveSharedApp).mockRejectedValue({
      response: { status: 400, data: { message: "token_url resolves to a private address" } },
    });
    const w = (wrapper = await mountTab());
    await w.find('[data-test="ai-shared-app-pagerduty-edit"]').trigger("click");
    await w.find("form").trigger("submit");
    await flushPromises();
    expect(w.find('[data-test="ai-shared-app-save-error"]').text()).toContain(
      "token_url resolves to a private address",
    );
    expect(w.find("form").exists()).toBe(true);
  });

  it("deletes only after the confirmation", async () => {
    confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const w = (wrapper = await mountTab());
    await w.find('[data-test="ai-shared-app-pagerduty-delete"]').trigger("click");
    await flushPromises();
    expect(aiToolsets.deleteSharedApp).not.toHaveBeenCalled();
    await w.find('[data-test="ai-shared-app-pagerduty-delete"]').trigger("click");
    await flushPromises();
    expect(confirm).toHaveBeenLastCalledWith(
      expect.objectContaining({ confirmVariant: "destructive", focusCancel: true }),
    );
    expect(aiToolsets.deleteSharedApp).toHaveBeenCalledWith("acme", "pagerduty");
  });

  it("turns the org override off through the settings route", async () => {
    const w = (wrapper = await mountTab());
    await w.find('[data-test="ai-shared-apps-allow-override"]').trigger("click");
    await flushPromises();
    expect(aiToolsets.setSharedAppsSettings).toHaveBeenCalledWith("acme", {
      allow_org_override: false,
    });
  });

  it("makes no shared-app request outside the _meta org", async () => {
    const w = (wrapper = await mountTab({ meta_org: "_meta" }));
    expect(aiToolsets.sharedApps).not.toHaveBeenCalled();
    expect(aiToolsets.oauthRedirectUri).not.toHaveBeenCalled();
    expect(w.find('[data-test="ai-shared-apps-list"]').exists()).toBe(false);
  });

  it("says so when the apps cannot be loaded", async () => {
    vi.mocked(aiToolsets.sharedApps).mockRejectedValue({ response: { status: 500 } });
    const w = (wrapper = await mountTab());
    expect(w.find('[data-test="ai-shared-apps-load-failed"]').exists()).toBe(true);
  });
});
