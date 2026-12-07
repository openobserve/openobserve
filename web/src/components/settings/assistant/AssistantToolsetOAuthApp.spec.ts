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
import { describe, expect, it } from "vitest";

import { usesSharedApp } from "@/components/ai_toolsets/toolsetAuth";
import en from "@/locales/languages/en-US.json";

import { emptyFormAuth, type ToolsetFormAuth } from "./AssistantToolsetForm.schema";
import AssistantToolsetOAuthApp, { type OAuthAppMode } from "./AssistantToolsetOAuthApp.vue";

const SLACK = {
  id: "slack",
  kind: "mcp",
  label: "Slack",
  revision: 1,
  url_template: "https://mcp.slack.com/mcp",
  auth_options: [
    {
      type: "oauth_authorization_code",
      authorize_url: "https://slack.com/oauth/authorize",
      token_url: "https://slack.com/api/oauth.access",
      scope: "search:read",
    },
  ],
};

const SERVICENOW = {
  id: "servicenow",
  kind: "mcp",
  label: "ServiceNow",
  revision: 1,
  url_template: "https://{instance}.service-now.com/mcp",
  params: [{ name: "instance", label: "Instance" }],
  auth_options: [{ type: "oauth_authorization_code", scope: "mcp_server" }],
};

const SLACK_URL = SLACK.url_template;
const codeAuth = (patch: Partial<ToolsetFormAuth> = {}): ToolsetFormAuth => ({
  ...emptyFormAuth(),
  type: "oauth_authorization_code",
  authorize_url: SLACK.auth_options[0].authorize_url,
  token_url: SLACK.auth_options[0].token_url,
  scope: SLACK.auth_options[0].scope,
  ...patch,
});
const sharedAuth = () => codeAuth({ extra: { app: "shared" } });

function mountApp(props: Record<string, unknown> = {}) {
  return mount(AssistantToolsetOAuthApp, {
    props: {
      available: { allow_org_override: true, presets: ["slack"] },
      loading: false,
      preset: SLACK as never,
      url: SLACK_URL,
      editing: false,
      auth: codeAuth(),
      ...props,
    },
  });
}

const lastAuth = (w: ReturnType<typeof mountApp>) =>
  (w.emitted("update:auth")?.at(-1) as [ToolsetFormAuth] | undefined)?.[0];
const lastMode = (w: ReturnType<typeof mountApp>) =>
  (w.emitted("update:mode")?.at(-1) as [OAuthAppMode] | undefined)?.[0];

describe("AssistantToolsetOAuthApp", () => {
  it("waits for the lookup before it commits to a mode", () => {
    const w = mountApp({ loading: true, available: undefined });
    expect(lastMode(w)).toBe("loading");
    expect(w.emitted("update:auth")).toBeUndefined();
  });

  describe("a shared app exists for the preset", () => {
    it("defaults a new toolset to the installation's app", () => {
      const w = mountApp();
      expect(lastAuth(w)?.extra.app).toBe("shared");
      expect(usesSharedApp(lastAuth(w))).toBe(true);
    });

    it("shows the shared state, and offers their own app while overrides are allowed", async () => {
      const w = mountApp({ auth: sharedAuth() });
      expect(lastMode(w)).toBe("shared");
      expect(w.find('[data-test="ai-toolset-oauth-app-shared"]').text()).toContain("Slack");
      await w.find('[data-test="ai-toolset-oauth-app-use-own"]').trigger("click");
      const own = lastAuth(w)!;
      expect(own.extra.app).toBeUndefined();
      expect(own.authorize_url).toBe(SLACK.auth_options[0].authorize_url);
      expect(own.token_url).toBe(SLACK.auth_options[0].token_url);
    });

    it("offers no own app once overrides are off", () => {
      const w = mountApp({
        auth: sharedAuth(),
        available: { allow_org_override: false, presets: ["slack"] },
      });
      expect(lastMode(w)).toBe("shared");
      expect(w.find('[data-test="ai-toolset-oauth-app-use-own"]').exists()).toBe(false);
    });

    it("lets the admin switch back after choosing their own, and never takes the choice back", async () => {
      const w = mountApp({ auth: sharedAuth() });
      await w.find('[data-test="ai-toolset-oauth-app-use-own"]').trigger("click");
      await w.setProps({ auth: lastAuth(w) });
      expect(lastMode(w)).toBe("own");
      const calls = w.emitted("update:auth")!.length;
      await w.find('[data-test="ai-toolset-oauth-app-use-shared"]').trigger("click");
      expect(w.emitted("update:auth")!.length).toBe(calls + 1);
      expect(lastAuth(w)?.extra.app).toBe("shared");
    });

    it("does not overwrite an own app the admin already typed", () => {
      const w = mountApp({ auth: codeAuth({ client_id: "typed" }) });
      expect(w.emitted("update:auth")).toBeUndefined();
      expect(lastMode(w)).toBe("own");
    });

    it("needs the own app for a custom MCP URL, and drops the shared choice", async () => {
      const w = mountApp({ url: "https://mcp.example/slack" });
      expect(w.emitted("update:auth")).toBeUndefined();
      expect(w.find('[data-test="ai-toolset-oauth-app-custom-url"]').exists()).toBe(true);
      await w.setProps({ auth: sharedAuth() });
      expect(lastAuth(w)?.extra.app).toBeUndefined();
    });
  });

  describe("no shared app for the preset", () => {
    it("shows the own app fields while overrides are allowed, and says an administrator can set one up", () => {
      const w = mountApp({ available: { allow_org_override: true, presets: [] } });
      expect(lastMode(w)).toBe("own");
      expect(w.emitted("update:auth")).toBeUndefined();
      expect(w.find('[data-test="ai-toolset-oauth-app-no-shared"]').text()).toBe(
        en.aiToolset.sharedApps.use.noShared.replace("{vendor}", "Slack"),
      );
      expect(w.find('[data-test="ai-toolset-oauth-app-use-shared"]').exists()).toBe(false);
    });

    it("says nothing about shared apps when the server has none to offer", () => {
      const w = mountApp({ available: undefined });
      expect(lastMode(w)).toBe("own");
      expect(w.find('[data-test="ai-toolset-oauth-app"]').exists()).toBe(false);
    });

    it("says nothing about shared apps on a custom URL, a preset that cannot share, or an edit", () => {
      const none = { available: { allow_org_override: true, presets: [] } };
      for (const props of [
        { ...none, url: "https://mcp.example/slack" },
        { ...none, preset: SERVICENOW, url: "https://dev1.service-now.com/mcp" },
        { ...none, editing: true, auth: codeAuth({ client_id: "mine" }) },
      ]) {
        expect(mountApp(props).find('[data-test="ai-toolset-oauth-app-no-shared"]').exists()).toBe(
          false,
        );
      }
    });

    it("asks for an administrator when overrides are off, and offers no own app", () => {
      const w = mountApp({ available: { allow_org_override: false, presets: [] } });
      expect(lastMode(w)).toBe("blocked");
      expect(w.find('[data-test="ai-toolset-oauth-app-needs-admin"]').text()).toContain(
        en.aiToolset.sharedApps.use.needsAdmin.replace("{vendor}", "Slack"),
      );
      expect(w.find('[data-test="ai-toolset-oauth-app-use-own"]').exists()).toBe(false);
    });

    it("never blocks a preset that cannot share an app", () => {
      const w = mountApp({
        preset: SERVICENOW,
        url: "https://dev1.service-now.com/mcp",
        available: { allow_org_override: false, presets: [] },
      });
      expect(lastMode(w)).toBe("own");
    });

    it("never blocks a custom MCP", () => {
      const w = mountApp({
        preset: null,
        available: { allow_org_override: false, presets: [] },
      });
      expect(lastMode(w)).toBe("own");
    });

    it("tells a saved shared toolset its app is gone, and offers their own while allowed", () => {
      const w = mountApp({
        editing: true,
        auth: sharedAuth(),
        available: { allow_org_override: true, presets: [] },
      });
      expect(lastMode(w)).toBe("blocked");
      expect(w.find('[data-test="ai-toolset-oauth-app-use-own"]').exists()).toBe(true);
    });
  });

  describe("editing keeps the saved choice", () => {
    it("keeps a saved own app although a shared app now exists", () => {
      const w = mountApp({ editing: true, auth: codeAuth({ client_id: "mine" }) });
      expect(w.emitted("update:auth")).toBeUndefined();
      expect(lastMode(w)).toBe("own");
    });

    it("keeps an own app with empty fields too", () => {
      const w = mountApp({ editing: true });
      expect(w.emitted("update:auth")).toBeUndefined();
    });

    it("keeps a saved shared app", () => {
      const w = mountApp({ editing: true, auth: sharedAuth() });
      expect(w.emitted("update:auth")).toBeUndefined();
      expect(lastMode(w)).toBe("shared");
    });

    it("lets a saved own app switch to the shared one even when overrides are off", async () => {
      const w = mountApp({
        editing: true,
        auth: codeAuth({ client_id: "mine" }),
        available: { allow_org_override: false, presets: ["slack"] },
      });
      await w.find('[data-test="ai-toolset-oauth-app-use-shared"]').trigger("click");
      expect(lastAuth(w)?.extra.app).toBe("shared");
    });

    it("keeps a saved own app without blocking it when overrides are off", () => {
      const w = mountApp({
        editing: true,
        auth: codeAuth({ client_id: "mine" }),
        available: { allow_org_override: false, presets: [] },
      });
      expect(lastMode(w)).toBe("own");
    });

    it("treats a default URL written with its default port as the default URL", () => {
      const w = mountApp({
        editing: true,
        url: "https://mcp.slack.com:443/mcp",
        auth: codeAuth({ client_id: "mine" }),
        available: { allow_org_override: false, presets: ["slack"] },
      });
      expect(w.find('[data-test="ai-toolset-oauth-app-own-refused"]').exists()).toBe(true);
    });
  });
});
