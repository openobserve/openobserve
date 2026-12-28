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

import AssistantToolsetOAuthConnection from "./AssistantToolsetOAuthConnection.vue";

const mountPanel = (props: Record<string, unknown>) =>
  mount(AssistantToolsetOAuthConnection, {
    props: {
      redirectUri: "https://o2.example.com/web/ai/toolsets/oauth/callback",
      connection: { connectedAs: "bot@vendor.example.com" },
      reconnectRequired: false,
      connecting: false,
      canManage: true,
      canConnect: true,
      canDisconnect: true,
      ...props,
    },
  });

const refreshTag = (w: ReturnType<typeof mountPanel>) =>
  w.find('[data-test="ai-toolset-oauth-refresh-state"]');

describe("AssistantToolsetOAuthConnection", () => {
  it("shows the token refresh state next to the connected account", () => {
    expect(refreshTag(mountPanel({ refresh: "refreshing" })).text()).toBe("Refreshing");
    expect(refreshTag(mountPanel({ refresh: "retrying" })).text()).toBe(
      "Failed refresh - retrying with backoff",
    );
    expect(refreshTag(mountPanel({ refresh: "failed" })).text()).toBe(
      "Refresh failed. Check the API auth if it keeps failing",
    );
  });

  it("shows no refresh state while the refresh is OK or nobody is connected", () => {
    const ok = mountPanel({});
    expect(refreshTag(ok).exists()).toBe(false);
    expect(ok.find('[data-test="ai-toolset-oauth-connected-as"]').text()).toContain(
      "bot@vendor.example.com",
    );
    const gone = mountPanel({ connection: null, reconnectRequired: true, refresh: "failed" });
    expect(refreshTag(gone).exists()).toBe(false);
    expect(gone.find('[data-test="ai-toolset-oauth-reconnect-required"]').exists()).toBe(true);
  });

  it("never shows Connected next to a reconnect line", () => {
    for (const props of [{ reconnectRequired: true }, { appChanged: true }]) {
      const w = mountPanel(props);
      expect(w.find('[data-test="ai-toolset-oauth-connected-as"]').exists()).toBe(false);
      expect(w.find('[data-test="ai-toolset-oauth-not-connected"]').exists()).toBe(true);
      expect(w.find('[data-test="ai-toolset-oauth-reconnect-required"]').exists()).toBe(true);
    }
  });

  it("keeps Disconnect while a connection is stored, whatever state it is in", async () => {
    const disconnect = (w: ReturnType<typeof mountPanel>) =>
      w.find('[data-test="ai-toolset-oauth-disconnect"]');
    for (const props of [
      {},
      { reconnectRequired: true },
      { appChanged: true, canConnect: false },
    ]) {
      const w = mountPanel(props);
      await disconnect(w).trigger("click");
      expect(w.emitted("disconnect")).toHaveLength(1);
    }
    expect(disconnect(mountPanel({ connection: null })).exists()).toBe(false);
    expect(disconnect(mountPanel({ appChanged: true, canManage: false })).exists()).toBe(false);
  });

  it("says the installation's app changed instead of blaming the vendor", () => {
    const w = mountPanel({ appChanged: true });
    expect(w.find('[data-test="ai-toolset-oauth-reconnect-required"]').text()).toBe(
      "This installation's app changed or was removed. Connect again.",
    );
  });
});
