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

import { afterEach, describe, expect, it, vi } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";

vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vuex")>()),
  useStore: () => ({ state: { selectedOrganization: { identifier: "acme" } } }),
}));

import i18n from "@/locales";
import AgentSetupDrawer from "./AgentSetupDrawer.vue";

// ── Stubs ───────────────────────────────────────────────────────────────────
// ODrawer is stubbed open-regardless so the composer is always in the DOM; the
// tabs are the real components (their v-model wiring is what's under test).

const ODrawerStub = {
  name: "ODrawer",
  props: ["open", "side", "size", "title", "subTitle"],
  template: "<div><slot /></div>",
};

const OInputStub = {
  name: "OInput",
  props: ["modelValue", "label", "placeholder", "required", "size"],
  emits: ["update:modelValue"],
  template:
    '<input :value="modelValue" v-bind="$attrs" @input="$emit(\'update:modelValue\', $event.target.value)" />',
};

const OButtonStub = {
  name: "OButton",
  template: '<button v-bind="$attrs" @click="$emit(\'click\')"><slot /></button>',
};

const OTagStub = { name: "OTag", template: "<span><slot /></span>" };

const RouterLinkStub = {
  name: "RouterLink",
  props: ["to"],
  template: "<a><slot /></a>",
};

const STUBS = {
  RouterLink: RouterLinkStub,
  ODrawer: ODrawerStub,
  OInput: OInputStub,
  OButton: OButtonStub,
  OTag: OTagStub,
};

const BASE_PROPS = {
  open: true,
  scriptUrl: "https://example.test/install.sh",
  o2Url: "http://host.docker.internal:5080",
  org: "default",
  token: "o2syn_test",
  locationName: "lcl-dev",
};

function mountDrawer(props: Record<string, unknown> = {}) {
  return mount(AgentSetupDrawer, {
    props: { ...BASE_PROPS, ...props },
    global: { plugins: [i18n], stubs: STUBS },
  }) as VueWrapper;
}

function command(wrapper: VueWrapper): string {
  return wrapper.find('[data-test="synthetics-agent-setup-install-cmd"]').text();
}

// Reka's TabsTrigger doesn't activate from a synthetic jsdom click, so the tab
// strip is driven through the v-model contract it exposes — which is the part
// this component owns. OTabs' own click handling is covered by its own suite.
async function selectTab(wrapper: VueWrapper, dataTest: string, name: string) {
  wrapper.findComponent(`[data-test="${dataTest}"]`).vm.$emit("update:modelValue", name);
  await flushPromises();
}

describe("AgentSetupDrawer", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  describe("agent type tabs", () => {
    it("should default to the net probe and omit --type from the command", () => {
      wrapper = mountDrawer();

      expect(wrapper.find('[data-test="synthetics-agent-setup-type-tabs"]').exists()).toBe(true);
      expect(command(wrapper)).not.toContain("--type=browser");
    });

    it("should open on the browser tab when agentType is browser", () => {
      wrapper = mountDrawer({ agentType: "browser" });

      expect(command(wrapper)).toContain("--type=browser");
    });

    it("should add --type=browser when the browser tab is selected", async () => {
      wrapper = mountDrawer();
      await selectTab(wrapper, "synthetics-agent-setup-type-tabs", "browser");

      expect(command(wrapper)).toContain("--type=browser");
    });

    it("should drop --type=browser when switching back to the net probe", async () => {
      wrapper = mountDrawer({ agentType: "browser" });
      await selectTab(wrapper, "synthetics-agent-setup-type-tabs", "protocol");

      expect(command(wrapper)).not.toContain("--type=browser");
    });
  });

  describe("platform tabs under browser", () => {
    it("should offer the native-binary platforms for the net probe", () => {
      wrapper = mountDrawer();
      const tabs = wrapper.find('[data-test="synthetics-agent-setup-platform-tabs"]');

      expect(tabs.find('[data-otab-name="linux"]').exists()).toBe(true);
      expect(tabs.find('[data-otab-name="windows"]').exists()).toBe(true);
    });

    it("should hide the native-binary platforms for the browser agent", async () => {
      wrapper = mountDrawer();
      await selectTab(wrapper, "synthetics-agent-setup-type-tabs", "browser");
      const tabs = wrapper.find('[data-test="synthetics-agent-setup-platform-tabs"]');

      expect(tabs.find('[data-otab-name="docker"]').exists()).toBe(true);
      expect(tabs.find('[data-otab-name="k8s"]').exists()).toBe(true);
      expect(tabs.find('[data-otab-name="linux"]').exists()).toBe(false);
      expect(tabs.find('[data-otab-name="windows"]').exists()).toBe(false);
    });

    it("should fall back to docker when browser is picked from a native-binary platform", async () => {
      wrapper = mountDrawer();
      await selectTab(wrapper, "synthetics-agent-setup-platform-tabs", "linux");
      expect(command(wrapper)).toContain("--platform=linux");

      await selectTab(wrapper, "synthetics-agent-setup-type-tabs", "browser");
      expect(command(wrapper)).toContain("--platform=docker");
      expect(command(wrapper)).not.toContain("--platform=linux");
    });
  });

  describe("quoting", () => {
    const NAME = `Bob's "$(id)" \u2019x\u2019`;

    it("should single-quote the names for bash", () => {
      wrapper = mountDrawer({ locationName: NAME, agentName: "a'b $HOME" });

      expect(command(wrapper)).toContain(
        `--location='Bob'\\''s "$(id)" \u2019x\u2019' \\\n  --agent-name='a'\\''b $HOME'`,
      );
    });

    it("should single-quote the names for PowerShell, doubling straight and curly quotes", async () => {
      wrapper = mountDrawer({ locationName: NAME, agentName: "a'b $HOME" });
      await selectTab(wrapper, "synthetics-agent-setup-platform-tabs", "windows");

      expect(command(wrapper)).toContain(
        `-Location 'Bob''s "$(id)" \u2019\u2019x\u2019\u2019' \`\n  -AgentName 'a''b $HOME'`,
      );
    });

    it("should keep readable quoted placeholders when the values are blank", async () => {
      wrapper = mountDrawer({ locationName: "  ", token: null, org: null });
      expect(command(wrapper)).toContain("--location='<location-name>'");
      expect(command(wrapper)).toContain("--token='<o2syn-token>'");
      expect(command(wrapper)).toContain("--org='<org>'");

      await selectTab(wrapper, "synthetics-agent-setup-platform-tabs", "windows");
      expect(command(wrapper)).toContain("-Location '<location-name>'");
    });
  });

  describe("token hint", () => {
    const HINT = '[data-test="synthetics-agent-setup-token-hint"]';
    const LINK = '[data-test="synthetics-agent-setup-tokens-link"]';

    const expectHint = () => {
      expect(wrapper.findAll(HINT)).toHaveLength(1);
      expect(wrapper.find(HINT).text()).toContain("<o2syn-token>");
      expect(wrapper.find(LINK).text()).toBe("Synthetics Tokens");
      expect(wrapper.findComponent(LINK).props("to")).toEqual({
        name: "syntheticsTokens",
        query: { org_identifier: "acme" },
      });
    };

    it("should link the Synthetics Tokens page when no token is available", () => {
      wrapper = mountDrawer({ token: null });

      expectHint();
    });

    it("should show the same hint under a fallback command that holds the placeholder", () => {
      wrapper = mountDrawer({
        scriptUrl: null,
        token: null,
        install: "docker run -e AGENT_TOKEN=<o2syn-token> agent",
      });

      expect(command(wrapper)).toContain("docker run");
      expectHint();
    });

    it("should not show the hint under a fallback command that holds a real token", () => {
      wrapper = mountDrawer({
        scriptUrl: null,
        token: null,
        install: "docker run -e AGENT_TOKEN=o2syn_test agent",
      });

      expect(wrapper.find(HINT).exists()).toBe(false);
    });

    it("should not show the hint when a token is present", () => {
      wrapper = mountDrawer();

      expect(wrapper.find(HINT).exists()).toBe(false);
    });
  });
});
