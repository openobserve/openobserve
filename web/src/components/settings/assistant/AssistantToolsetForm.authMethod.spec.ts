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
import { click } from "@/test/unit/helpers/draftDom";
import { fillField } from "@/test/unit/helpers/fillField";

import AssistantToolsetForm from "./AssistantToolsetForm.vue";
import { settingsHarness } from "./assistantSettings.test-helpers";

const { fake } = vi.hoisted(() => ({
  fake: {
    current: null as ReturnType<
      typeof import("@/components/ai-assistant/__tests__/fakeAssistant").fakeAssistant
    > | null,
  },
}));

vi.mock("@/composables/assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/assistant")>()),
  useAssistantCapability: () => fake.current!.handle,
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));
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
  },
}));

const TOKEN = {
  type: "headers",
  headers: [{ name: "Authorization", placeholder: "Bearer <key>" }],
};
const CLIENT = { type: "oauth_client_credentials", token_url: "https://sso.example/token" };
const CODE = {
  type: "oauth_authorization_code",
  authorize_url: "https://github.example/login/oauth/authorize",
  token_url: "https://github.example/login/oauth/access_token",
  scope: "repo read:org",
};

const preset = (id: string, label: string, auth_options: unknown[], extra = {}) => ({
  id,
  kind: "mcp",
  label,
  revision: 2,
  url_template: `https://mcp.${id}.example/mcp`,
  auth_options,
  allowed_tools: ["list"],
  write_tools: [],
  ...extra,
});

const DYNATRACE = preset("dynatrace", "Dynatrace", [TOKEN, CLIENT]);
const JIRA = preset("jira", "Jira", [TOKEN, CLIENT]);
const GITHUB = preset("github", "GitHub", [
  { ...TOKEN, help: "Use a fine-grained personal access token." },
  { ...CODE, help: "Sign in as a dedicated account.", refresh_lifetime: "6 months" },
]);
const SLACK = preset("slack", "Slack", [CODE]);
const ARGO = preset("argo", "Argo CD", [TOKEN]);
const PRESETS = [DYNATRACE, JIRA, GITHUB, SLACK, ARGO];

const savedRecord = (presetId: string, data: Record<string, unknown>) => ({
  id: "ts_1",
  name: presetId,
  kind: "mcp",
  description: "",
  needs_credentials: false,
  data: {
    schema: 2,
    url: `https://mcp.${presetId}.example/mcp`,
    timeout_seconds: 30,
    allowed_tools: ["list"],
    preset: { id: presetId, revision: 2 },
    ...data,
  },
});

async function settle() {
  await flushPromises();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flushPromises();
}

let wrapper: ReturnType<typeof mount> | null = null;

async function mountForm(props: Record<string, unknown>, query: Record<string, string> = {}) {
  const h = settingsHarness({});
  await h.router.push({ path: "/settings/ai_toolsets", query });
  wrapper = mount(AssistantToolsetForm, {
    props: { existing: [], mergeSecrets: true, ...props },
    global: { plugins: h.plugins },
    attachTo: document.body,
  });
  await settle();
  return wrapper;
}

const add = (id: string) => mountForm({}, { action: "add", preset: id });
const edit = (record: unknown) => {
  vi.mocked(aiToolsets.get).mockResolvedValue({ data: record } as never);
  return mountForm({ editId: "ts_1" });
};

async function choose(method: string) {
  click(`ai-toolset-auth-method-${method}`);
  await settle();
}

async function save(w: ReturnType<typeof mount>) {
  await w.find("form").trigger("submit");
  await settle();
}

const exists = (w: ReturnType<typeof mount>, test: string) =>
  w.find(`[data-test="${test}"]`).exists();
const state = (w: ReturnType<typeof mount>, method: string) =>
  w.find(`[data-test="ai-toolset-auth-method-${method}"]`).attributes("data-state");
const created = () => vi.mocked(aiToolsets.create).mock.calls[0][1] as { data: any };
const updated = () => vi.mocked(aiToolsets.update).mock.calls[0][2] as { data: any };

beforeEach(() => {
  fake.current = fakeAssistant("available");
  vi.mocked(aiToolsets.prebuilt).mockResolvedValue({ data: { presets: PRESETS } } as never);
  vi.mocked(aiToolsets.create).mockResolvedValue({ data: {} } as never);
  vi.mocked(aiToolsets.update).mockResolvedValue({ data: {} } as never);
  vi.mocked(aiToolsets.discover).mockRejectedValue({ response: { status: 503 } });
  vi.mocked(aiToolsets.oauthRedirectUri).mockResolvedValue({
    data: { redirect_uri: "https://o2.example/web/ai/toolsets/oauth/callback" },
  } as never);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("AssistantToolsetForm auth method", () => {
  it("hides the choice when a preset offers one method, and shows only that method", async () => {
    const slack = await add("slack");
    expect(exists(slack, "ai-toolset-auth-method")).toBe(false);
    expect(exists(slack, "ai-toolset-authorize-url")).toBe(true);
    expect(exists(slack, "ai-toolset-header-0-input")).toBe(false);
    slack.unmount();
    wrapper = null;

    const argo = await add("argo");
    expect(exists(argo, "ai-toolset-auth-method")).toBe(false);
    expect(exists(argo, "ai-toolset-header-0-input")).toBe(true);
    expect(exists(argo, "ai-toolset-oauth")).toBe(false);
  });

  it("shows the choice for two methods, labelled, with the first as the default", async () => {
    const w = await add("github");
    expect(exists(w, "ai-toolset-auth-method")).toBe(true);
    expect(w.find('[data-test="ai-toolset-auth-method"]').text()).toContain(
      "OAuth (sign in with GitHub)",
    );
    expect(w.find('[data-test="ai-toolset-auth-method"]').text()).toContain(
      en.aiToolset.authMethod.token,
    );
    expect(state(w, "headers")).toBe("checked");
    expect(exists(w, "ai-toolset-header-0-input")).toBe(true);
    expect(exists(w, "ai-toolset-oauth")).toBe(false);

    await choose("oauth_authorization_code");
    expect(exists(w, "ai-toolset-header-0-input")).toBe(false);
    expect(exists(w, "ai-toolset-oauth")).toBe(true);
    expect(w.find('[data-test="ai-toolset-authorize-url"] input').element).toHaveProperty(
      "value",
      CODE.authorize_url,
    );
    expect(w.find('[data-test="ai-toolset-scope"] input').element).toHaveProperty(
      "value",
      CODE.scope,
    );
  });

  it.each([
    ["dynatrace", "oauth_client_credentials", en.aiToolset.authMethod.oauthClientCredentials],
    ["jira", "oauth_client_credentials", en.aiToolset.authMethod.oauthClientCredentials],
    ["github", "oauth_authorization_code", "OAuth (sign in with GitHub)"],
  ])("offers %s a token and its OAuth method, token first", async (id, method, label) => {
    const w = await add(id);
    expect(state(w, "headers")).toBe("checked");
    expect(w.find(`[data-test="ai-toolset-auth-method-${method}"]`).exists()).toBe(true);
    expect(w.find('[data-test="ai-toolset-auth-method"]').text()).toContain(label);
    await choose(method);
    expect(state(w, method)).toBe("checked");
  });

  it("opens an OAuth-first preset on OAuth with its defaults", async () => {
    const first = { ...GITHUB, auth_options: [CODE, TOKEN] };
    vi.mocked(aiToolsets.prebuilt).mockResolvedValue({ data: { presets: [first] } } as never);
    const w = await add("github");
    expect(state(w, "oauth_authorization_code")).toBe("checked");
    expect(exists(w, "ai-toolset-header-0-input")).toBe(false);
  });

  it("shows each method's help and refresh lifetime for the selected method", async () => {
    const w = await add("github");
    const help = () => w.find('[data-test="ai-toolset-auth-method-help"]');
    expect(help().text()).toContain("fine-grained personal access token");
    expect(help().text()).not.toContain("6 months");
    await choose("oauth_authorization_code");
    expect(help().text()).toContain("Sign in as a dedicated account.");
    expect(help().text()).toContain("6 months");
    expect(help().text()).toContain(en.aiToolset.authMethod.reconnectHint);
    expect(help().text()).not.toContain("fine-grained");
  });

  it("drops the token from the saved payload when the method switches to OAuth", async () => {
    const w = await add("github");
    await fillField("ai-toolset-header-0-input", "Bearer typed");
    await choose("oauth_authorization_code");
    await fillField("ai-toolset-client-id", "app-1");
    await fillField("ai-toolset-client-secret", "app-secret");
    await save(w);
    const { data } = created();
    expect(data.headers).toEqual({});
    expect(data.auth).toMatchObject({
      type: "oauth_authorization_code",
      client_id: "app-1",
      client_secret: "app-secret",
      authorize_url: CODE.authorize_url,
    });
    expect(JSON.stringify(data)).not.toContain("Bearer typed");
  });

  it("drops the client secret from the saved payload when the method switches to a token", async () => {
    const w = await add("jira");
    await choose("oauth_client_credentials");
    await fillField("ai-toolset-client-id", "svc");
    await fillField("ai-toolset-client-secret", "svc-secret");
    await choose("headers");
    await fillField("ai-toolset-header-0-input", "Bearer jira");
    await save(w);
    const { data } = created();
    expect(data.headers).toEqual({ Authorization: "Bearer jira" });
    expect(data).not.toHaveProperty("auth");
    expect(JSON.stringify(data)).not.toContain("svc-secret");
  });

  it("asks for the client id of a chosen client-credentials method", async () => {
    const w = await add("dynatrace");
    await choose("oauth_client_credentials");
    await save(w);
    expect(aiToolsets.create).not.toHaveBeenCalled();
    expect(w.text()).toContain(en.aiToolset.clientIdRequired);
  });

  it("preselects the method an edited toolset was saved with", async () => {
    const stored = await edit(
      savedRecord("dynatrace", {
        headers: {},
        auth: {
          type: "oauth_client_credentials",
          token_url: CLIENT.token_url,
          client_id: "svc",
          client_secret: "***",
        },
      }),
    );
    expect(state(stored, "oauth_client_credentials")).toBe("checked");
    expect(exists(stored, "ai-toolset-header-0-input")).toBe(false);
    expect(stored.find('[data-test="ai-toolset-client-id"] input').element).toHaveProperty(
      "value",
      "svc",
    );
    stored.unmount();
    wrapper = null;

    const token = await edit(savedRecord("github", { headers: { Authorization: "***" } }));
    expect(state(token, "headers")).toBe("checked");
    expect(exists(token, "ai-toolset-header-0-unchanged")).toBe(true);
    expect(exists(token, "ai-toolset-oauth")).toBe(false);
  });

  it("clears the token on save when an edited toolset switches to OAuth", async () => {
    const w = await edit(savedRecord("github", { headers: { Authorization: "***" } }));
    await choose("oauth_authorization_code");
    await fillField("ai-toolset-client-id", "app-1");
    await fillField("ai-toolset-client-secret", "app-secret");
    await save(w);
    const { data } = updated();
    expect(data.headers).toEqual({});
    expect(data.auth).toMatchObject({ type: "oauth_authorization_code", client_id: "app-1" });
  });

  it("clears every token row, not just Authorization, when an edited toolset switches to OAuth", async () => {
    const w = await edit(
      savedRecord("github", { headers: { Authorization: "***", "X-Api-Key": "***" } }),
    );
    await choose("oauth_authorization_code");
    expect(exists(w, "ai-toolset-header-0-input")).toBe(false);
    expect(exists(w, "ai-toolset-header-0-unchanged")).toBe(false);
    await fillField("ai-toolset-client-id", "app-1");
    await fillField("ai-toolset-client-secret", "app-secret");
    await save(w);
    expect(updated().data.headers).toEqual({});
  });

  it("clears the OAuth app on save when an edited toolset switches to a token", async () => {
    const w = await edit(
      savedRecord("dynatrace", {
        headers: {},
        auth: {
          type: "oauth_client_credentials",
          token_url: CLIENT.token_url,
          client_id: "svc",
          client_secret: "***",
        },
      }),
    );
    await choose("headers");
    await fillField("ai-toolset-header-0-input", "Bearer new");
    await save(w);
    const { data } = updated();
    expect(data.headers).toEqual({ Authorization: "Bearer new" });
    expect(data).not.toHaveProperty("auth");
  });

  it("restores the saved OAuth app when the saved method is chosen again", async () => {
    const w = await edit(
      savedRecord("dynatrace", {
        headers: {},
        auth: {
          type: "oauth_client_credentials",
          token_url: CLIENT.token_url,
          client_id: "svc",
          client_secret: "***",
        },
      }),
    );
    await choose("headers");
    await choose("oauth_client_credentials");
    expect(w.find('[data-test="ai-toolset-client-id"] input').element).toHaveProperty(
      "value",
      "svc",
    );
    expect(exists(w, "ai-toolset-header-0-input")).toBe(false);
  });

  it("brings the saved token back, still kept, when its method is chosen again", async () => {
    const w = await edit(savedRecord("github", { headers: { Authorization: "***" } }));
    await choose("oauth_authorization_code");
    expect(exists(w, "ai-toolset-header-0-unchanged")).toBe(false);
    await choose("headers");
    expect(exists(w, "ai-toolset-header-0-unchanged")).toBe(true);
    // Back on the saved method nothing differs, so there is nothing to save.
    await w.find('[data-test="ai-toolset-description-input"] textarea').setValue("x");
    await w.find('[data-test="ai-toolset-description-input"] textarea').setValue("");
    await settle();
    await save(w);
    expect(aiToolsets.update).not.toHaveBeenCalled();
  });

  it("titles a chosen client-credentials method without the optional marker", async () => {
    const w = await add("jira");
    await choose("oauth_client_credentials");
    const oauth = w.find('[data-test="ai-toolset-oauth"]').text();
    expect(oauth).toContain(en.aiToolset.authMethod.clientCredentialsHint);
    expect(oauth).not.toContain("(optional)");
  });

  it("gives a toolset saved on a method its preset dropped the token fields", async () => {
    const w = await edit(
      savedRecord("argo", {
        headers: {},
        auth: { type: "oauth_client_credentials", token_url: CLIENT.token_url, client_id: "x" },
      }),
    );
    expect(exists(w, "ai-toolset-header-0-input")).toBe(true);
    expect(exists(w, "ai-toolset-oauth")).toBe(false);
  });

  it("leaves Custom MCP as it was: headers and client credentials, no choice, no authorization code", async () => {
    const w = await mountForm({}, { action: "add", kind: "mcp" });
    expect(exists(w, "ai-toolset-auth-method")).toBe(false);
    expect(exists(w, "ai-toolset-oauth")).toBe(true);
    expect(exists(w, "ai-toolset-authorize-url")).toBe(false);
    expect(exists(w, "ai-toolset-oauth-connection")).toBe(false);
    await fillField("ai-toolset-name-input", "mine");
    await fillField("ai-toolset-mcp-url", "https://mine.example/mcp");
    await fillField("ai-toolset-token-url", "https://sso.example/token");
    await fillField("ai-toolset-client-id", "svc");
    await fillField("ai-toolset-client-secret", "svc-secret");
    await save(w);
    expect(created().data.auth).toMatchObject({
      type: "oauth_client_credentials",
      client_id: "svc",
      client_secret: "svc-secret",
    });
  });
});
