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
import { queryClient } from "@/composables/query/queryClient";
import { mcpOAuthKeys } from "@/services/mcp_oauth.querykeys";
import type { McpPolicySwitches } from "@/types/mcpOAuth";
import McpPolicy from "./McpPolicy.vue";

const { get, put } = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock("@/services/http", () => ({ default: () => ({ get, put }) }));

const ALL_ON = { mcp: true, local_apps: true, web_apps: true };
const OFF = { ...ALL_ON, local_apps: false };

/** Policy per org as the server holds it; GET reads it and PUT writes it. */
let server: Record<string, McpPolicySwitches> = {};
const orgOf = (url: string) => url.split("/")[2];
const write = (url: string, body: Partial<McpPolicySwitches>) => {
  Object.assign(server[orgOf(url)], body);
  return { data: { ...server[orgOf(url)] } };
};

const mountPolicy = async () => {
  const w = mount(McpPolicy, { props: { org: "acme", orgName: "Acme Prod" } });
  await flushPromises();
  return w;
};

const row = (w: ReturnType<typeof mount>, name: string) =>
  w.find(`[data-test="mcp-policy-${name}"]`);

const toggleOf = (w: ReturnType<typeof mount>, name: string) =>
  row(w, name).find('[role="switch"]');

const flip = async (w: ReturnType<typeof mount>) => {
  await toggleOf(w, "local_apps").trigger("click");
  await flushPromises();
};

beforeEach(() => {
  vi.clearAllMocks();
  queryClient.clear();
  server = { acme: { ...ALL_ON }, beta: { ...ALL_ON } };
  get.mockImplementation((url: string) => Promise.resolve({ data: { ...server[orgOf(url)] } }));
  put.mockImplementation((url: string, body: Partial<McpPolicySwitches>) =>
    Promise.resolve(write(url, body)),
  );
});

describe("McpPolicy", () => {
  it("policy_put_sends_only_toggled_switch", async () => {
    const w = await mountPolicy();

    await flip(w);

    expect(put).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledWith("/api/acme/mcp_oauth/policy", { local_apps: false });
    expect(toggleOf(w, "local_apps").attributes("aria-checked")).toBe("false");
    expect(row(w, "local_apps").find('[data-test="mcp-policy-local_apps-off"]').text()).toContain(
      "Apps on people's computers are turned off for this organization.",
    );
    expect(toggleOf(w, "mcp").attributes("aria-checked")).toBe("true");
  });

  it("a failed save puts the switch back and says what failed", async () => {
    put.mockRejectedValue(Object.assign(new Error("boom"), { response: { status: 500 } }));
    const w = await mountPolicy();

    await toggleOf(w, "web_apps").trigger("click");
    await flushPromises();

    expect(toggleOf(w, "web_apps").attributes("aria-checked")).toBe("true");
    expect(row(w, "web_apps").find('[data-test="mcp-policy-web_apps-failed"]').text()).toBe(
      "Couldn't turn Web apps off. Try again.",
    );
  });

  it.each([
    {
      name: "a saved answer after a switch to beta",
      ok: true,
      path: "beta",
      acme: OFF,
      shown: "true",
    },
    {
      name: "a failed answer after a switch to beta",
      ok: false,
      path: "beta",
      acme: ALL_ON,
      shown: "true",
    },
    {
      name: "a save still pending after acme, beta and back to acme",
      ok: true,
      path: "back",
      acme: { ...OFF, web_apps: false },
      shown: "false",
    },
    {
      name: "a save still pending when the tab is closed and opened again",
      ok: true,
      path: "remount",
      acme: { ...OFF, web_apps: false },
      shown: "false",
    },
  ])("$name shows what the server holds", async ({ ok, path, acme, shown }) => {
    let settle!: () => void;
    put.mockImplementationOnce(
      (url: string, body: Partial<McpPolicySwitches>) =>
        new Promise((resolve, reject) => {
          settle = () => (ok ? resolve(write(url, body)) : reject(new Error("boom")));
        }),
    );
    let w = await mountPolicy();
    await flip(w);
    if (path === "remount") {
      w.unmount();
      w = await mountPolicy();
    } else {
      await w.setProps({ org: "beta", orgName: "Beta" });
      await flushPromises();
      expect(toggleOf(w, "local_apps").attributes("disabled")).toBeUndefined();
    }
    if (path === "back") {
      await w.setProps({ org: "acme", orgName: "Acme Prod" });
      await flushPromises();
    }
    if (path !== "beta") {
      expect(toggleOf(w, "local_apps").attributes("aria-checked")).toBe("false");
      for (const name of ["mcp", "local_apps", "web_apps"]) {
        expect(toggleOf(w, name).attributes("disabled")).toBeDefined();
      }
      await flip(w);
      expect(put).toHaveBeenCalledTimes(1);
      server.acme.web_apps = false;
    }
    settle();
    await flushPromises();

    expect(queryClient.getQueryData(mcpOAuthKeys.policy("acme"))).toEqual(acme);
    expect(queryClient.getQueryData(mcpOAuthKeys.policy("beta"))).toEqual(
      path === "remount" ? undefined : ALL_ON,
    );
    expect(toggleOf(w, "local_apps").attributes("aria-checked")).toBe(shown);
    expect(toggleOf(w, "local_apps").attributes("disabled")).toBeUndefined();
    expect(w.find('[data-test="mcp-policy-local_apps-failed"]').exists()).toBe(false);
    await flip(w);
    expect(put).toHaveBeenLastCalledWith(
      `/api/${path === "beta" ? "beta" : "acme"}/mcp_oauth/policy`,
      {
        local_apps: shown !== "true",
      },
    );
  });
});
