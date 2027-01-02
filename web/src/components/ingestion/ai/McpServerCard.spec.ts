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

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { markFullConfigLoaded } from "@/composables/useFullConfigLoad";
import { flushPromises, mount } from "@vue/test-utils";
import { ref } from "vue";
import { createStore } from "vuex";
import { createMemoryHistory, createRouter, createWebHistory } from "vue-router";
import i18n from "@/locales";
import { b64EncodeStandard } from "@/utils/zincutils";
import type { McpCredential } from "@/composables/useMcpCredential";

vi.mock("@/aws-exports", () => ({ default: { isEnterprise: "true", isCloud: "false" } }));

const mcp = vi.hoisted(() => ({
  generate: vi.fn(),
  generating: false,
  error: "",
  credential: null as McpCredential | null,
}));

vi.mock("@/composables/useMcpCredential", async () => {
  const actual = await vi.importActual<typeof import("@/composables/useMcpCredential")>(
    "@/composables/useMcpCredential",
  );
  return {
    ...actual,
    useMcpCredential: () => ({
      generate: mcp.generate,
      generating: ref(mcp.generating),
      error: ref(mcp.error),
      credential: ref(mcp.credential),
    }),
  };
});

import McpServerCard from "./McpServerCard.vue";
import { MCP_READONLY_ROLE } from "@/composables/useMcpCredential";
import en from "@/locales/languages/en-US.json";

// Stubbed so assertions read the props rather than highlight.js-decorated markup.
const CODE_BLOCK_STUB = {
  name: "OCodeBlock",
  template: '<div data-test="mcp-code">{{ codeMasked ?? code }}</div>',
  props: ["code", "codeMasked", "lang", "chrome", "filename"],
};

const CREDENTIAL: McpCredential = {
  email: "mcp-abc.default@sa.internal",
  token: "tok_123",
  role: MCP_READONLY_ROLE,
  scope: "readonly",
};

// Several blocks render (endpoint, credential, config), so pick by data-test.
const codeBlock = (wrapper: ReturnType<typeof mount>, test: string) =>
  wrapper.findAllComponents(CODE_BLOCK_STUB).find((c) => c.attributes("data-test") === test)!;
const configBlock = (wrapper: ReturnType<typeof mount>) =>
  codeBlock(wrapper, "ai-integrations-mcp-config");

const mountCard = (zoConfig: Record<string, unknown> = {}) =>
  mount(McpServerCard, {
    props: { subs: { url: "https://o2.example.com", org: "default", token: "t" } },
    global: {
      plugins: [
        i18n,
        createStore({ state: { zoConfig: { sso_enabled: false, ...zoConfig } } }),
        createRouter({
          history: createWebHistory(),
          routes: [
            { path: "/", component: { template: "<div />" } },
            {
              path: "/settings/ai_toolsets",
              name: "aiToolsets",
              component: { template: "<div />" },
            },
          ],
        }),
      ],
      stubs: { OCodeBlock: CODE_BLOCK_STUB },
    },
  });

beforeEach(() => markFullConfigLoaded("default"));

describe("McpServerCard", () => {
  beforeEach(() => {
    mcp.generate.mockClear();
    mcp.generating = false;
    mcp.error = "";
    mcp.credential = null;
  });

  // The card is a host for the shared setup card, not a layout of its own.
  describe("layout", () => {
    it("renders three steps through the shared setup card, with no hero of its own", () => {
      const wrapper = mountCard();

      expect(wrapper.findComponent({ name: "SetupCardRenderer" }).exists()).toBe(true);
      expect(wrapper.findAllComponents({ name: "OStep" })).toHaveLength(3);
      // The IAM page header already names the card.
      expect(wrapper.find(".c-hero").exists()).toBe(false);
    });

    it("puts the endpoint on the first step", () => {
      const wrapper = mountCard();

      expect(codeBlock(wrapper, "ai-integrations-mcp-endpoint").props("code")).toBe(
        "https://o2.example.com/api/default/mcp",
      );
    });
  });

  describe("skills", () => {
    it("offers the OpenObserve skill install command as the last step", () => {
      const wrapper = mountCard();

      expect(codeBlock(wrapper, "ai-integrations-mcp-skills-cmd").props("code")).toBe(
        "npx @openobserve/skills add --all",
      );
    });

    it("opens the skills repo in a new tab without an opener", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const wrapper = mountCard();

      await wrapper.find('[data-test="ai-integrations-mcp-skills-repo-btn"]').trigger("click");

      expect(open).toHaveBeenCalledWith(
        "https://www.npmjs.com/package/@openobserve/skills",
        "_blank",
        "noopener,noreferrer",
      );
      open.mockRestore();
    });
  });

  describe("auth mode", () => {
    it.each([{ sso_enabled: true }, { mcp_oauth_enabled: true }])(
      "offers OAuth and defaults to it with %o",
      (zoConfig) => {
        const wrapper = mountCard(zoConfig);

        expect(wrapper.find('[data-test="ai-integrations-mcp-auth-oauth"]').exists()).toBe(true);
        expect(wrapper.find('[data-test="ai-integrations-mcp-credential"]').exists()).toBe(false);
      },
    );

    // OAuth mode carries the same banner weight as token mode, so the pane is not one bare line.
    it("explains OAuth in a banner rather than a lone caption", () => {
      const wrapper = mountCard({ sso_enabled: true });

      const note = wrapper.find('[data-test="ai-integrations-mcp-oauth-note"]');
      expect(note.exists()).toBe(true);
      expect(note.text()).toContain("Sign in with your browser");
    });

    // With neither OAuth server on, discovery 404s, so offering the tab would strand the user.
    it("hides OAuth and forces token mode when SSO is disabled", () => {
      const wrapper = mountCard({ sso_enabled: false });

      expect(wrapper.find('[data-test="ai-integrations-mcp-auth-oauth"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="ai-integrations-mcp-credential"]').exists()).toBe(true);
    });
  });

  describe("credential", () => {
    it("does not mint anything until Generate is clicked", () => {
      const wrapper = mountCard();

      expect(mcp.generate).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="ai-integrations-mcp-generate-btn"]').exists()).toBe(true);
    });

    it("does not mint one while OAuth mode is active", () => {
      const wrapper = mountCard({ sso_enabled: true });

      expect(mcp.generate).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="ai-integrations-mcp-generate-btn"]').exists()).toBe(false);
    });

    it("disables Generate with a lock and mints nothing when mcp is license-locked", async () => {
      const wrapper = mountCard({ features: { mcp: "locked" } });

      const btn = wrapper
        .findAllComponents({ name: "OButton" })
        .find((b) => b.attributes("data-test") === "ai-integrations-mcp-generate-btn")!;
      expect(btn.props("disabled")).toBe(true);
      expect(btn.props("iconLeft")).toBe("lock");
      await btn.trigger("click");
      expect(mcp.generate).not.toHaveBeenCalled();
    });

    it("disables Manage with a lock when mcp is license-locked", () => {
      mcp.credential = CREDENTIAL;
      const wrapper = mountCard({ features: { mcp: "locked" } });

      const btn = wrapper
        .findAllComponents({ name: "OButton" })
        .find((b) => b.attributes("data-test") === "ai-integrations-mcp-manage-btn")!;
      expect(btn.props("disabled")).toBe(true);
      expect(btn.props("iconLeft")).toBe("lock");
    });

    it("keeps Generate live when mcp is enabled", () => {
      const wrapper = mountCard({ features: { mcp: "enabled" } });

      const btn = wrapper
        .findAllComponents({ name: "OButton" })
        .find((b) => b.attributes("data-test") === "ai-integrations-mcp-generate-btn")!;
      expect(btn.props("disabled")).toBeFalsy();
      expect(btn.props("iconLeft")).toBeUndefined();
    });

    it("mints once per click", async () => {
      const wrapper = mountCard();

      await wrapper.find('[data-test="ai-integrations-mcp-generate-btn"]').trigger("click");

      expect(mcp.generate).toHaveBeenCalledTimes(1);
    });

    // The server decides what it can do; a client-side gate would hide the reason.
    it("offers Generate even with rbac and service accounts disabled", () => {
      const wrapper = mountCard({ rbac_enabled: false, service_account_enabled: false });

      expect(wrapper.find('[data-test="ai-integrations-mcp-generate-btn"]').exists()).toBe(true);
    });

    it("shows the failure and keeps the button when minting is rejected", () => {
      mcp.error = "Service Accounts Not Enabled";
      const wrapper = mountCard();

      expect(wrapper.find('[data-test="ai-integrations-mcp-credential-error"]').text()).toBe(
        "Service Accounts Not Enabled",
      );
      expect(wrapper.find('[data-test="ai-integrations-mcp-generate-btn"]').exists()).toBe(true);
    });

    it("shows progress on the button rather than swapping the panel", () => {
      mcp.generating = true;
      const wrapper = mountCard();

      expect(wrapper.find('[data-test="ai-integrations-mcp-credential-creating"]').exists()).toBe(
        false,
      );
      expect(wrapper.find('[data-test="ai-integrations-mcp-generate-btn"]').exists()).toBe(true);
    });

    it("injects the minted token into the client snippet", () => {
      mcp.credential = CREDENTIAL;
      const wrapper = mountCard();
      const expected = `Basic ${b64EncodeStandard(`${CREDENTIAL.email}:${CREDENTIAL.token}`)}`;

      expect(configBlock(wrapper).props("code")).toContain(expected);
    });

    // The copyable code carries the token; nothing rendered on the page may.
    it("masks the token in every rendered code block", () => {
      mcp.credential = CREDENTIAL;
      const wrapper = mountCard();
      const header = codeBlock(wrapper, "ai-integrations-mcp-credential-header");

      expect(wrapper.text()).not.toContain(CREDENTIAL.token);
      expect(configBlock(wrapper).props("codeMasked")).toContain("Basic \u2022");
      expect(header.props("codeMasked")).toContain("Basic \u2022");
      expect(header.props("code")).toContain(
        b64EncodeStandard(`${CREDENTIAL.email}:${CREDENTIAL.token}`),
      );
    });

    // CredentialCodeBlock expanded [BASIC_PASSCODE] on screen, printing a real credential.
    it("shows a placeholder header, not a credential, before generating", () => {
      const wrapper = mountCard();
      const block = configBlock(wrapper);

      expect(block.props("code")).toContain("Basic <your-token>");
      expect(block.props("codeMasked")).toBeUndefined();
      expect(wrapper.text()).not.toContain("[BASIC_PASSCODE]");
    });

    it("labels the snippet with the selected client's config file", async () => {
      const wrapper = mountCard();

      // SSO is off in this mount, so the client picker is the only tab strip.
      await wrapper.findComponent({ name: "OTabs" }).vm.$emit("update:modelValue", "cursor");

      const block = configBlock(wrapper);
      expect(block.props("lang")).toBe("json");
      expect(block.props("filename")).toBe("~/.cursor/mcp.json");
      expect(block.props("chrome")).toBe("editor");
    });
  });

  describe("credential scope", () => {
    it("names the shared role when the account was scoped read-only", () => {
      mcp.credential = CREDENTIAL;
      const wrapper = mountCard();

      expect(wrapper.find('[data-test="ai-integrations-mcp-readonly-note"]').text()).toContain(
        MCP_READONLY_ROLE,
      );
      expect(wrapper.find('[data-test="ai-integrations-mcp-readonly-warn"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="ai-integrations-mcp-security"]').exists()).toBe(false);
    });

    it("warns when the account ended up with no role", () => {
      mcp.credential = { ...CREDENTIAL, role: null, scope: "unscoped" };
      const wrapper = mountCard();

      expect(wrapper.find('[data-test="ai-integrations-mcp-readonly-warn"]').text()).toContain(
        MCP_READONLY_ROLE,
      );
    });

    // RBAC off is the expected OSS outcome, not a failure — no warning styling.
    it("explains the unscoped token when RBAC is off", () => {
      mcp.credential = { ...CREDENTIAL, role: null, scope: "rbacDisabled" };
      const wrapper = mountCard();

      expect(wrapper.find('[data-test="ai-integrations-mcp-rbac-note"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="ai-integrations-mcp-readonly-warn"]').exists()).toBe(false);
    });
  });
});

describe("McpServerCard with the assistant", () => {
  const blank = { template: "<div />" };

  async function mountOnClientTab(ssoEnabled: boolean, isOrgAdmin = true) {
    const router = createRouter({
      history: createWebHistory(),
      routes: [
        { path: "/", component: blank },
        { path: "/settings/ai_toolsets", name: "aiToolsets", component: blank },
      ],
    });
    const w = mount(McpServerCard, {
      props: { subs: { url: "https://o2.example.com", org: "default", token: "t" } },
      global: {
        plugins: [
          i18n,
          router,
          createStore({
            state: {
              zoConfig: { sso_enabled: ssoEnabled, is_org_admin: isOrgAdmin },
              selectedOrganization: { identifier: "default" },
            },
          }),
        ],
        stubs: { OCodeBlock: { template: "<div />" } },
      },
    });
    // The client picker is the last tab strip; the auth picker only renders with SSO.
    const strips = w.findAllComponents({ name: "OTabs" });
    await strips[strips.length - 1].vm.$emit("update:modelValue", "cursor");
    await flushPromises();
    return w;
  }

  beforeEach(() => {
    mcp.generating = false;
    mcp.error = "";
    mcp.credential = null;
  });

  it("names the assistant and links to its toolsets", async () => {
    const w = await mountOnClientTab(false);
    expect(w.find('[data-test="mcp-server-assistant-parity"]').text()).toBe(
      `Your agent gets the same tools and permissions as ${en.brand.autobot}. Tools ${en.brand.autobot} itself can use are set up in Settings › ${en.brand.autobot} Integrations.`,
    );
    expect(w.find('[data-test="mcp-server-assistant-toolsets-link"]').attributes("href")).toBe(
      "/settings/ai_toolsets?org_identifier=default",
    );
  });

  it("names the toolsets path without a link for a member, since the page is admin only", async () => {
    const w = await mountOnClientTab(false, false);
    expect(w.find('[data-test="mcp-server-assistant-toolsets-link"]').exists()).toBe(false);
    expect(w.find('[data-test="mcp-server-assistant-parity"]').text()).toContain(
      `Settings › ${en.brand.autobot} Integrations`,
    );
  });

  it("puts Copy configuration first in token mode and discloses the token in the link", async () => {
    const w = await mountOnClientTab(false);
    expect(w.find('[data-test="ai-integrations-mcp-copy-config-btn"]').exists()).toBe(true);
    const install = w.find('[data-test="ai-integrations-mcp-install-btn"]');
    const note = w.find('[data-test="ai-integrations-mcp-deeplink-token-note"]');
    expect(note.text()).toBe("This link includes your access token.");
    expect(install.attributes("aria-describedby")).toBe(note.attributes("id"));
  });

  it("shows <your-token> in the snippet and says how to replace it in words", async () => {
    const w = await mountOnClientTab(false);
    const codes = w.findAll("[code]").map((block) => block.attributes("code") ?? "");
    expect(codes.some((code) => code.includes("Basic <your-token>"))).toBe(true);
    expect(codes.join("\n")).not.toContain("base64 of service-account-email");
    expect(w.find('[data-test="ai-integrations-mcp-token-placeholder-note"]').text()).toContain(
      "Replace <your-token> with the token you generate above",
    );
  });

  it("keeps the deep link primary with no disclosure in OAuth mode", async () => {
    const w = await mountOnClientTab(true);
    expect(w.find('[data-test="ai-integrations-mcp-copy-config-btn"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-integrations-mcp-deeplink-token-note"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-integrations-mcp-install-btn"]').exists()).toBe(true);
  });
});

describe("McpServerCard client from the URL", () => {
  const blank = { template: "<div />" };
  const mounted: ReturnType<typeof mount>[] = [];
  afterEach(() => mounted.splice(0).forEach((w) => w.unmount()));

  async function mountAt(search: string) {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/", component: blank }],
    });
    await router.push(`/${search}`);
    const w = mount(McpServerCard, {
      props: { subs: { url: "https://o2.example.com", org: "default", token: "t" } },
      global: {
        plugins: [i18n, router, createStore({ state: { zoConfig: { sso_enabled: false } } })],
        stubs: { OCodeBlock: CODE_BLOCK_STUB },
      },
    });
    mounted.push(w);
    await flushPromises();
    return { w, router };
  }
  const selected = (w: ReturnType<typeof mount>) =>
    w.findAllComponents({ name: "OTabs" }).at(-1)!.props("modelValue");

  it("opens on the client named by ?client= and keeps the default for an unknown id", async () => {
    expect(selected((await mountAt("?client=windsurf")).w)).toBe("windsurf");
    expect(selected((await mountAt("?client=nope")).w)).toBe("claudeCode");
    expect(selected((await mountAt("")).w)).toBe("claudeCode");
  });

  it("switches client when the URL changes while the card is open, and ignores an unknown id", async () => {
    const { w, router } = await mountAt("?client=cursor");
    await router.push("/?client=codex");
    await flushPromises();
    expect(selected(w)).toBe("codex");
    await router.push("/?client=nope");
    await flushPromises();
    expect(selected(w)).toBe("codex");
  });

  it("re-applies a repeat pick whose URL already names the client, then drops the nonce", async () => {
    const { w, router } = await mountAt("?client=cursor");
    w.findAllComponents({ name: "OTabs" }).at(-1)!.vm.$emit("update:modelValue", "windsurf");
    await flushPromises();
    expect(selected(w)).toBe("windsurf");
    await router.push("/?client=cursor&palette_intent=a");
    await flushPromises();
    expect(selected(w)).toBe("cursor");
    expect(router.currentRoute.value.query).toEqual({ client: "cursor" });
  });
});
