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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import type { Router } from "vue-router";
import i18n from "@/locales";
import config from "@/aws-exports";
import slack from "@/services/slack";
import { queryClient } from "@/composables/query/queryClient";
import Slack from "./Slack.vue";
import { axiosError, installationView, makeSlackStore, ok } from "@/test/unit/helpers/slack";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { makePaletteRouter, addPick } from "@/test/unit/helpers/paletteRouter";

vi.mock("@/aws-exports", () => ({ default: { isEnterprise: "true", isCloud: "false" } }));
vi.mock("@/services/slack", () => ({
  default: {
    listInstallations: vi.fn(),
    getPrerequisites: vi.fn(),
    listOncallUnlinked: vi.fn(),
    getInsightsSettings: vi.fn(),
    getHelpContact: vi.fn(),
    putHelpContact: vi.fn(),
    getLinking: vi.fn(),
    updateLinking: vi.fn(),
  },
}));

const stub = (name: string, props: string[] = []) => ({
  name,
  props,
  template: `<div data-test-stub="${name}" />`,
});
const STUBS = {
  SlackConnectEmpty: stub("SlackConnectEmpty", ["isCloud", "available", "upgradeCandidates"]),
  SlackSelfHostedWizard: stub("SlackSelfHostedWizard", ["installation"]),
  SlackWorkspaceCard: {
    name: "SlackWorkspaceCard",
    props: ["installation", "isCloud"],
    template: '<div data-test-stub="SlackWorkspaceCard"><slot name="oncall" /><slot /></div>',
  },
  SlackLinkingSection: stub("SlackLinkingSection", ["installation"]),
  SlackChannelDefaults: stub("SlackChannelDefaults", ["installationId"]),
  SlackUninstallDialog: stub("SlackUninstallDialog", ["open", "mode", "installation"]),
  SlackOrgAccess: stub("SlackOrgAccess", ["installation"]),
  SlackSwitchAllCard: stub("SlackSwitchAllCard", ["installation"]),
  SlackInsightsSection: stub("SlackInsightsSection", ["installations"]),
};

describe("Slack settings Command K add-workspace pick", () => {
  let router: Router;
  let wrapper: VueWrapper<any>;
  const setupPageShown = () => wrapper.find('[data-test-stub="SlackConnectEmpty"]').exists();

  const mountAt = async (query: Record<string, string> = {}) => {
    router = makePaletteRouter("slack");
    await router.push({ name: "slack", query });
    wrapper = mount(Slack, {
      global: { plugins: [router, i18n, makeSlackStore({ slack_enabled: true })], stubs: STUBS },
    });
    await flushPromises();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    config.isEnterprise = "true";
    config.isCloud = "false";
    vi.mocked(slack.listInstallations).mockReturnValue(
      ok({ installations: [installationView()], available: [] }) as any,
    );
    vi.mocked(slack.listOncallUnlinked).mockResolvedValue(axiosReply({ members: [] }));
    vi.mocked(slack.getInsightsSettings).mockRejectedValue(axiosError(404));
    queryClient.clear();
  });
  afterEach(() => {
    wrapper?.unmount();
    document.body.innerHTML = "";
  });

  it("opens the setup for another workspace, and drops the pick from the URL", async () => {
    await mountAt();
    expect(setupPageShown()).toBe(false);
    await router.push(addPick("slack", "a"));
    await flushPromises();
    expect(setupPageShown()).toBe(true);
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "test-org" });
  });

  it("opens the setup for a pick that arrives with the page, once the workspaces have loaded", async () => {
    await mountAt({ org_identifier: "test-org", action: "add", palette_intent: "a" });
    expect(setupPageShown()).toBe(true);
  });

  it("opens nothing when the reader may not manage Slack", async () => {
    vi.mocked(slack.getInsightsSettings).mockReturnValue(ok({ can_edit: false }) as any);
    await mountAt();
    await router.push(addPick("slack", "a"));
    await flushPromises();
    expect(setupPageShown()).toBe(false);
  });

  it("ignores a pick that carries the reader to another page", async () => {
    await mountAt();
    await router.push({ name: "elsewhere", query: { action: "add", palette_intent: "a" } });
    await flushPromises();
    expect(setupPageShown()).toBe(false);
  });
});
