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

import AssistantToolsetForm from "./AssistantToolsetForm.vue";
import { settingsHarness } from "./assistantSettings.test-helpers";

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
  default: { name: "QueryEditorStub", props: ["query"], render: () => null },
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
    oauthStart: vi.fn(),
    oauthExchange: vi.fn(),
    oauthDisconnect: vi.fn(),
    sharedAppsAvailable: vi.fn(),
  },
}));

const AUTHORIZE = "https://slack.example/oauth/authorize";
const SLACK = {
  id: "slack",
  kind: "mcp",
  label: "Slack",
  revision: 1,
  url_template: "https://mcp.slack.example/mcp",
  auth_options: [
    {
      type: "oauth_authorization_code",
      authorize_url: AUTHORIZE,
      token_url: "https://slack.example/oauth/token",
      scope: "search:read",
    },
  ],
  allowed_tools: ["search"],
  write_tools: [],
  tool_classes: [],
};

const SHARED_TOOLSET = {
  id: "ts_1",
  name: "slack",
  kind: "mcp",
  description: "Slack",
  needs_credentials: false,
  updated_at: 1,
  data: {
    url: SLACK.url_template,
    timeout_seconds: 30,
    headers: {},
    preset: { id: "slack", revision: 1 },
    auth: { type: "oauth_authorization_code", app: "shared", connected_as: "bot" },
    allowed_tools: ["search"],
  },
};

const ADD_SLACK = { action: "add", preset: "slack" };

let wrapper: ReturnType<typeof mount> | null = null;

async function settle() {
  await flushPromises();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flushPromises();
}

async function mountForm(props: Record<string, unknown>, query: Record<string, string> = {}) {
  const h = settingsHarness();
  await h.router.push({ path: "/settings/ai_toolsets", query });
  const w = mount(AssistantToolsetForm, {
    props: { existing: [], mergeSecrets: true, ...props },
    global: { plugins: h.plugins },
    attachTo: document.body,
  });
  await settle();
  return w;
}

const available = (allow_org_override: boolean, presets: string[]) =>
  vi.mocked(aiToolsets.sharedAppsAvailable).mockResolvedValue({
    data: { allow_org_override, presets },
  } as never);

async function save(w: ReturnType<typeof mount>) {
  await w.find("form").trigger("submit");
  await settle();
}

const createdAuth = () =>
  (vi.mocked(aiToolsets.create).mock.calls[0][1] as { data: { auth?: unknown } }).data.auth;

beforeEach(() => {
  fake.current = fakeAssistant("available");
  vi.mocked(aiToolsets.create).mockResolvedValue({ data: {} } as never);
  vi.mocked(aiToolsets.update).mockResolvedValue({ data: {} } as never);
  vi.mocked(aiToolsets.prebuilt).mockResolvedValue({ data: { presets: [SLACK] } } as never);
  vi.mocked(aiToolsets.discover).mockRejectedValue({ response: { status: 503 } });
  vi.mocked(aiToolsets.oauthRedirectUri).mockResolvedValue({
    data: { redirect_uri: "https://o2.example/web/ai/toolsets/oauth/callback" },
  } as never);
  available(true, ["slack"]);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("AssistantToolsetForm with a shared OAuth app", () => {
  it("defaults a new toolset to the installation's app: no client fields, no redirect URI", async () => {
    const w = (wrapper = await mountForm({}, ADD_SLACK));
    expect(w.find('[data-test="ai-toolset-oauth-app-shared"]').exists()).toBe(true);
    for (const field of ["authorize-url", "token-url", "client-id", "client-secret", "scope"])
      expect(w.find(`[data-test="ai-toolset-${field}"]`).exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-oauth-redirect-uri"]').exists()).toBe(false);
    await save(w);
    expect(createdAuth()).toEqual({ type: "oauth_authorization_code", app: "shared" });
  });

  it("swaps the preset's own-app help for one line while on the installation's app", async () => {
    const help = "Register an OAuth app and paste its client ID and secret.";
    vi.mocked(aiToolsets.prebuilt).mockResolvedValue({
      data: { presets: [{ ...SLACK, help }] },
    } as never);
    const w = (wrapper = await mountForm({}, ADD_SLACK));
    expect(w.text()).toContain(en.aiToolset.sharedApps.use.sharedHelp.replace("{vendor}", "Slack"));
    expect(w.text()).not.toContain(help);
    // Said once: the section line carries the instruction, the fieldset note only names the app.
    expect(w.find('[data-test="ai-toolset-oauth-app-shared"]').text()).toContain(
      "Connects through this installation's Slack app.",
    );
    expect(w.text()).not.toContain("Nothing to register");
    const steps = w.find('[data-test="ai-toolset-tools-hint"]');
    expect(steps.text()).toContain(en.aiToolset.stepRefresh);
    expect(steps.text()).not.toContain("credentials");
    await w.find('[data-test="ai-toolset-oauth-app-use-own"]').trigger("click");
    await settle();
    expect(w.text()).toContain(help);
    const own = w.find('[data-test="ai-toolset-tools-hint"] ol').findAll("li");
    expect(own.map((li) => li.text())).toEqual([
      expect.stringContaining("credentials"),
      expect.stringContaining("Click Connect"),
    ]);
  });

  it("shows the own app fields, from the preset defaults, once the admin picks their own", async () => {
    const w = (wrapper = await mountForm({}, ADD_SLACK));
    await w.find('[data-test="ai-toolset-oauth-app-use-own"]').trigger("click");
    await settle();
    expect(
      (w.find('[data-test="ai-toolset-authorize-url"] input').element as HTMLInputElement).value,
    ).toBe(AUTHORIZE);
    await save(w);
    expect(aiToolsets.create).not.toHaveBeenCalled();
    await w.find('[data-test="ai-toolset-client-id"] input').setValue("own-id");
    await w.find('[data-test="ai-toolset-client-secret"] input').setValue("own-secret");
    await save(w);
    expect(createdAuth()).toEqual({
      type: "oauth_authorization_code",
      authorize_url: AUTHORIZE,
      token_url: SLACK.auth_options[0].token_url,
      client_id: "own-id",
      client_secret: "own-secret",
      scope: "search:read",
    });
  });

  it("offers no own app while overrides are off", async () => {
    available(false, ["slack"]);
    const w = (wrapper = await mountForm({}, ADD_SLACK));
    expect(w.find('[data-test="ai-toolset-oauth-app-shared"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-toolset-oauth-app-use-own"]').exists()).toBe(false);
  });

  it("asks for an administrator when no shared app exists and overrides are off, and cannot save", async () => {
    available(false, []);
    const w = (wrapper = await mountForm({}, ADD_SLACK));
    expect(w.find('[data-test="ai-toolset-oauth-app-needs-admin"]').text()).toContain(
      en.aiToolset.sharedApps.use.needsAdmin.replace("{vendor}", "Slack"),
    );
    expect(w.find('[data-test="ai-toolset-oauth-connect"]').attributes("disabled")).toBeDefined();
    expect(w.find('[data-test="ai-toolset-client-id"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-save-btn"]').attributes("disabled")).toBeDefined();
  });

  it("keeps today's own app form when no shared app exists and overrides are allowed", async () => {
    available(true, []);
    const w = (wrapper = await mountForm({}, ADD_SLACK));
    expect(w.find('[data-test="ai-toolset-oauth-app-no-shared"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-toolset-oauth-app-use-shared"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-client-id"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-toolset-oauth-redirect-uri"]').exists()).toBe(true);
  });

  it.each([true, false])(
    "disconnects a sign-in whose shared app was removed, own apps allowed: %s",
    async (allowOwn) => {
      available(allowOwn, []);
      vi.mocked(aiToolsets.get).mockResolvedValue({
        data: {
          ...SHARED_TOOLSET,
          status: { state: "failing", since: 1, connection: "app_changed" },
        },
      } as never);
      vi.mocked(aiToolsets.oauthDisconnect).mockResolvedValue({ data: {} } as never);
      const w = (wrapper = await mountForm({ editId: "ts_1" }));
      expect(w.find('[data-test="ai-toolset-oauth-not-connected"]').exists()).toBe(true);
      await w.find('[data-test="ai-toolset-oauth-disconnect"]').trigger("click");
      await settle();
      expect(aiToolsets.oauthDisconnect).toHaveBeenCalledWith("acme", "ts_1");
    },
  );

  it("shows the backend's override_disabled refusal in words", async () => {
    vi.mocked(aiToolsets.create).mockRejectedValue({
      response: { status: 400, data: { code: "override_disabled" } },
    });
    const w = (wrapper = await mountForm({}, ADD_SLACK));
    await save(w);
    expect(w.find('[data-test="ai-toolset-form-error"]').text()).toBe(
      en.aiToolset.sharedApps.errors.override_disabled,
    );
  });

  it("words the refusal from its code even when the backend also sends a message", async () => {
    vi.mocked(aiToolsets.create).mockRejectedValue({
      response: { status: 400, data: { code: "not_set_up", message: "No Slack app yet" } },
    });
    const w = (wrapper = await mountForm({}, ADD_SLACK));
    await save(w);
    expect(w.find('[data-test="ai-toolset-form-error"]').text()).toBe(
      en.aiToolset.sharedApps.errors.not_set_up,
    );
  });

  describe("editing a saved toolset", () => {
    it("keeps its shared choice, connects through the operator's https authorize URL, and saves it unchanged", async () => {
      vi.mocked(aiToolsets.get).mockResolvedValue({ data: SHARED_TOOLSET } as never);
      const popup = { closed: false, close: vi.fn(), focus: vi.fn(), location: { href: "" } };
      vi.spyOn(window, "open").mockReturnValue(popup as never);
      vi.mocked(aiToolsets.oauthStart).mockResolvedValue({
        data: { authorize_url: "https://regional.example/authorize?state=signed" },
      } as never);
      const w = (wrapper = await mountForm({ editId: "ts_1" }));
      expect(w.find('[data-test="ai-toolset-oauth-app-shared"]').exists()).toBe(true);
      expect(w.find('[data-test="ai-toolset-client-id"]').exists()).toBe(false);
      await w.find('[data-test="ai-toolset-oauth-reconnect"]').trigger("click");
      await settle();
      expect(aiToolsets.oauthStart).toHaveBeenCalledWith("acme", "ts_1");
      expect(popup.location.href).toBe("https://regional.example/authorize?state=signed");

      await w.find('[data-test="ai-toolset-description-input"] textarea').setValue("Edited");
      await settle();
      await save(w);
      expect(vi.mocked(aiToolsets.update).mock.calls[0][2]).toMatchObject({
        data: { auth: { type: "oauth_authorization_code", app: "shared" } },
      });
    });

    it("refuses a non-https authorize URL", async () => {
      vi.mocked(aiToolsets.get).mockResolvedValue({ data: SHARED_TOOLSET } as never);
      const popup = { closed: false, close: vi.fn(), focus: vi.fn(), location: { href: "" } };
      vi.spyOn(window, "open").mockReturnValue(popup as never);
      vi.mocked(aiToolsets.oauthStart).mockResolvedValue({
        data: { authorize_url: "javascript:alert(1)" },
      } as never);
      const w = (wrapper = await mountForm({ editId: "ts_1" }));
      await w.find('[data-test="ai-toolset-oauth-reconnect"]').trigger("click");
      await settle();
      expect(popup.location.href).toBe("");
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    });

    it("shows the not_set_up refusal when Connect finds the app gone", async () => {
      vi.mocked(aiToolsets.get).mockResolvedValue({ data: SHARED_TOOLSET } as never);
      const popup = { closed: false, close: vi.fn(), focus: vi.fn(), location: { href: "" } };
      vi.spyOn(window, "open").mockReturnValue(popup as never);
      vi.mocked(aiToolsets.oauthStart).mockRejectedValue({
        response: { status: 400, data: { code: "not_set_up" } },
      });
      const w = (wrapper = await mountForm({ editId: "ts_1" }));
      await w.find('[data-test="ai-toolset-oauth-reconnect"]').trigger("click");
      await settle();
      expect(toast).toHaveBeenCalledWith({
        variant: "error",
        message: en.aiToolset.sharedApps.errors.not_set_up,
      });
    });

    it("still saves other fields when its shared app is gone", async () => {
      available(false, []);
      vi.mocked(aiToolsets.get).mockResolvedValue({ data: SHARED_TOOLSET } as never);
      const w = (wrapper = await mountForm({ editId: "ts_1" }));
      expect(w.find('[data-test="ai-toolset-oauth-app-needs-admin"]').exists()).toBe(true);
      expect(
        w.find('[data-test="ai-toolset-oauth-reconnect"]').attributes("disabled"),
      ).toBeDefined();
      await w.find('[data-test="ai-toolset-description-input"] textarea').setValue("Edited");
      await settle();
      await save(w);
      expect(vi.mocked(aiToolsets.update).mock.calls[0][2]).toMatchObject({
        data: { auth: { type: "oauth_authorization_code", app: "shared" } },
      });
    });

    it("keeps a saved own app although a shared app now exists", async () => {
      vi.mocked(aiToolsets.get).mockResolvedValue({
        data: {
          ...SHARED_TOOLSET,
          data: {
            ...SHARED_TOOLSET.data,
            auth: {
              type: "oauth_authorization_code",
              authorize_url: AUTHORIZE,
              token_url: SLACK.auth_options[0].token_url,
              client_id: "mine",
              client_secret: "***",
            },
          },
        },
      } as never);
      const w = (wrapper = await mountForm({ editId: "ts_1" }));
      expect(w.find('[data-test="ai-toolset-oauth-app-shared"]').exists()).toBe(false);
      expect(
        (w.find('[data-test="ai-toolset-client-id"] input').element as HTMLInputElement).value,
      ).toBe("mine");
      expect(w.find('[data-test="ai-toolset-oauth-app-use-shared"]').exists()).toBe(true);
    });

    it("tells a saved own app it is refused while overrides are off, and offers the installation's app", async () => {
      available(false, ["slack"]);
      vi.mocked(aiToolsets.get).mockResolvedValue({
        data: {
          ...SHARED_TOOLSET,
          data: {
            ...SHARED_TOOLSET.data,
            auth: {
              type: "oauth_authorization_code",
              authorize_url: AUTHORIZE,
              token_url: SLACK.auth_options[0].token_url,
              client_id: "mine",
              client_secret: "***",
            },
          },
        },
      } as never);
      const w = (wrapper = await mountForm({ editId: "ts_1" }));
      expect(w.find('[data-test="ai-toolset-oauth-app-own-refused"]').text()).toContain(
        en.aiToolset.sharedApps.use.ownRefused.replace("{vendor}", "Slack"),
      );
      expect(w.find('[data-test="ai-toolset-oauth-app-use-own"]').exists()).toBe(false);
      await w.find('[data-test="ai-toolset-oauth-app-use-shared"]').trigger("click");
      await settle();
      await save(w);
      expect(vi.mocked(aiToolsets.update).mock.calls[0][2]).toMatchObject({
        data: { auth: { type: "oauth_authorization_code", app: "shared" } },
      });
    });
  });
});

describe("AssistantToolsetForm on a preset that also offers a token", () => {
  const GITHUB = {
    id: "github",
    kind: "mcp",
    label: "GitHub",
    revision: 1,
    url_template: "https://{host}/mcp/",
    params: [{ name: "host", label: "Host", default: "api.example.com" }],
    auth_options: [
      { type: "headers", headers: [{ name: "Authorization" }] },
      {
        type: "oauth_authorization_code",
        authorize_url: "https://github.example/authorize",
        token_url: "https://github.example/token",
        scope: "repo",
      },
    ],
    allowed_tools: ["search"],
    write_tools: [],
    tool_classes: [],
  };
  const ADD_GITHUB = { action: "add", preset: "github" };
  const field = (w: ReturnType<typeof mount>, test: string) =>
    w.find(`[data-test="${test}"] input`);

  beforeEach(() => {
    vi.mocked(aiToolsets.prebuilt).mockResolvedValue({ data: { presets: [GITHUB] } } as never);
    available(true, ["github"]);
  });

  it("always uses the org's own app for OAuth, with no installation-app choice", async () => {
    const w = (wrapper = await mountForm({}, ADD_GITHUB));
    expect(w.find('[data-test="ai-toolset-oauth"]').exists()).toBe(false);
    await w.find('[data-test="ai-toolset-auth-method-oauth_authorization_code"]').trigger("click");
    await settle();
    expect(w.find('[data-test="ai-toolset-oauth-app"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-oauth-app-use-shared"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-oauth-app-shared"]').exists()).toBe(false);
    await field(w, "ai-toolset-client-id").setValue("own-id");
    await field(w, "ai-toolset-client-secret").setValue("own-secret");
    await save(w);
    const { data } = vi.mocked(aiToolsets.create).mock.calls[0][1] as { data: any };
    expect(data.auth).toMatchObject({ type: "oauth_authorization_code", client_id: "own-id" });
    expect(data.auth.app).toBeUndefined();
  });

  it("keeps the preset help on both methods and never shows the installation note", async () => {
    const help = "Use a fine-grained token.";
    vi.mocked(aiToolsets.prebuilt).mockResolvedValue({
      data: { presets: [{ ...GITHUB, help }] },
    } as never);
    const w = (wrapper = await mountForm({}, ADD_GITHUB));
    await w.find('[data-test="ai-toolset-auth-method-oauth_authorization_code"]').trigger("click");
    await settle();
    expect(w.text()).toContain(help);
    expect(w.text()).not.toContain(
      en.aiToolset.sharedApps.use.sharedHelp.replace("{vendor}", "GitHub"),
    );
    await w.find('[data-test="ai-toolset-auth-method-headers"]').trigger("click");
    await settle();
    expect(w.text()).toContain(help);
    expect(w.find('[data-test="ai-toolset-tools-hint"] ol').findAll("li")).toHaveLength(2);
    expect(w.text()).not.toContain(
      en.aiToolset.sharedApps.use.sharedHelp.replace("{vendor}", "GitHub"),
    );
  });

  it("clears the own app's secrets when the method goes back to a token", async () => {
    const w = (wrapper = await mountForm({}, ADD_GITHUB));
    await w.find('[data-test="ai-toolset-auth-method-oauth_authorization_code"]').trigger("click");
    await settle();
    await field(w, "ai-toolset-client-id").setValue("own-id");
    await field(w, "ai-toolset-client-secret").setValue("own-secret");
    await w.find('[data-test="ai-toolset-auth-method-headers"]').trigger("click");
    await settle();
    await field(w, "ai-toolset-header-0-input").setValue("Bearer typed");
    await save(w);
    const { data } = vi.mocked(aiToolsets.create).mock.calls[0][1] as { data: any };
    expect(data.auth).toBeUndefined();
    expect(data.headers).toEqual({ Authorization: "Bearer typed" });
  });

  it("shows no refusal or administrator note even when overrides are off", async () => {
    available(false, ["github"]);
    vi.mocked(aiToolsets.get).mockResolvedValue({
      data: {
        id: "ts_2",
        name: "github",
        kind: "mcp",
        description: "GitHub",
        needs_credentials: false,
        updated_at: 1,
        data: {
          url: "https://api.example.com/mcp/",
          timeout_seconds: 30,
          headers: { Authorization: "***" },
          preset: { id: "github", revision: 1 },
          allowed_tools: ["search"],
        },
      },
    } as never);
    const w = (wrapper = await mountForm({ editId: "ts_2" }));
    await w.find('[data-test="ai-toolset-auth-method-oauth_authorization_code"]').trigger("click");
    await settle();
    expect(w.find('[data-test="ai-toolset-oauth-app"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-oauth-app-needs-admin"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-oauth-app-own-refused"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-toolset-client-id"]').exists()).toBe(true);
  });
});
