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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { queryClient } from "@/composables/query/queryClient";

vi.mock("@/services/synthetics", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    default: {
      ...actual.default,
      listAgentTokens: vi.fn(),
      getAgentSetup: vi.fn(),
      createAgentToken: vi.fn(),
    },
  };
});

import SyntheticsTokens from "./SyntheticsTokens.vue";
import syntheticsService from "@/services/synthetics";

const token = (name: string, pre_cutover: boolean) => ({
  name,
  token: "o2syn_••••",
  is_default: false,
  enabled: true,
  agents: 1,
  created_by: "priya@acme.io",
  created_at: 0,
  pre_cutover,
});

const mountTokens = async (tokens: ReturnType<typeof token>[]) => {
  vi.mocked(syntheticsService.listAgentTokens).mockResolvedValue({ data: { tokens } } as any);
  const w = mount(SyntheticsTokens, {
    global: {
      plugins: [i18n, store, router],
      provide: { store },
      stubs: {
        OTable: {
          props: ["data"],
          template: `<div><div v-for="r in data" :key="r.name"><slot name="cell-name" :row="r" /></div></div>`,
        },
        ORefreshButton: true,
      },
    },
  });
  await flushPromises();
  return w;
};

describe("SyntheticsTokens pre-cutover tokens", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.clearAllMocks();
    vi.mocked(syntheticsService.getAgentSetup).mockResolvedValue({ data: null } as any);
  });

  it("shows the rotate banner and a Rotate required badge on each older token", async () => {
    const w = await mountTokens([
      token("agent-token eu-1", true),
      token("legacy-default", true),
      token("agent-token us-2", false),
    ]);
    expect(w.find("[data-test='synthetics-tokens-pre-cutover-banner']").text()).toContain(
      "2 agent tokens were created before agent tokens became admin-only",
    );
    expect(w.find("[data-test='synthetics-token-agent-token eu-1-rotate-required']").exists()).toBe(
      true,
    );
    expect(w.find("[data-test='synthetics-token-agent-token us-2-rotate-required']").exists()).toBe(
      false,
    );
  });

  it("shows no banner when every token is current", async () => {
    const w = await mountTokens([token("agent-token us-2", false)]);
    expect(w.find("[data-test='synthetics-tokens-pre-cutover-banner']").exists()).toBe(false);
  });
});

// ── script_agent tokens (design S18): rendered page, not only the helpers ──
describe("SyntheticsTokens script_agent tokens", () => {
  const mountList = async (data: Record<string, unknown>) => {
    vi.mocked(syntheticsService.listAgentTokens).mockResolvedValue({ data } as any);
    const w = mount(SyntheticsTokens, {
      global: {
        plugins: [i18n, store, router],
        provide: { store },
        stubs: {
          OTable: {
            props: ["data"],
            template: `<div><div v-for="r in data" :key="r.name">
              <slot name="cell-name" :row="r" /><slot name="cell-token" :row="r" />
            </div></div>`,
          },
          ODialog: { props: ["open"], template: '<div v-if="open"><slot /></div>' },
          ORefreshButton: true,
        },
      },
    });
    await flushPromises();
    return w;
  };

  beforeEach(() => {
    queryClient.clear();
    vi.clearAllMocks();
    vi.mocked(syntheticsService.getAgentSetup).mockResolvedValue({ data: null } as any);
  });

  it("tags a script_agent token and hides its value in the list", async () => {
    const w = await mountList({
      tokens: [
        { ...token("scripts-eu", false), kind: "script_agent" },
        { ...token("probe-eu", false), kind: "probe" },
      ],
    });
    expect(w.find("[data-test='synthetics-token-scripts-eu-kind-script-agent']").exists()).toBe(
      true,
    );
    expect(w.find("[data-test='synthetics-token-scripts-eu-hidden']").exists()).toBe(true);
    expect(w.find("[data-test='synthetics-token-scripts-eu-copy']").exists()).toBe(false);
    expect(w.find("[data-test='synthetics-token-probe-eu-copy']").exists()).toBe(true);
    expect(w.find("[data-test='synthetics-token-probe-eu-kind-script-agent']").exists()).toBe(
      false,
    );
  });

  it("offers the kind select to an admin only", async () => {
    const admin = await mountList({ tokens: [], can_create_script_agent: true });
    await admin.find("[data-test='synthetics-tokens-create-btn']").trigger("click");
    await flushPromises();
    expect(admin.find("[data-test='synthetics-token-kind-select']").exists()).toBe(true);
    admin.unmount();

    queryClient.clear();
    const user = await mountList({ tokens: [] });
    await user.find("[data-test='synthetics-tokens-create-btn']").trigger("click");
    await flushPromises();
    expect(user.find("[data-test='synthetics-token-name-input']").exists()).toBe(true);
    expect(user.find("[data-test='synthetics-token-kind-select']").exists()).toBe(false);
    user.unmount();
  });

  it("creates a script_agent token and says the value is shown once", async () => {
    vi.mocked(syntheticsService.createAgentToken).mockResolvedValue({
      data: { name: "scripts-eu", token: "o2syn_secret" },
    } as any);
    const w = await mountList({ tokens: [], can_create_script_agent: true });
    (w.vm as any).createKind = "script_agent";
    await (w.vm as any).createToken({ name: "scripts-eu" });
    await flushPromises();
    expect(syntheticsService.createAgentToken).toHaveBeenCalledWith(
      expect.any(String),
      "scripts-eu",
      "script_agent",
    );
    expect(w.find("[data-test='synthetics-token-shown-once']").exists()).toBe(true);
    w.unmount();
  });
});
