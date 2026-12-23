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

import AssistantToolsetStatus from "./AssistantToolsetStatus.vue";
import { parseToolsetRows } from "./assistantToolsets";

const rowWith = (status: Record<string, unknown>, enabled = true) =>
  parseToolsetRows([{ id: "1", name: "vendor", kind: "mcp", enabled, status }])[0];

const shown = (status: Record<string, unknown>, enabled = true) =>
  mount(AssistantToolsetStatus, { props: { row: rowWith(status, enabled) } })
    .find('[data-test="ai-toolset-vendor-status"]')
    .text();

describe("AssistantToolsetStatus", () => {
  it("labels each refresh state of a sign-in", () => {
    expect(shown({ state: "ok", connection: "refreshing" })).toBe("Refreshing");
    expect(shown({ state: "ok", connection: "retrying" })).toBe(
      "Failed refresh - retrying with backoff",
    );
    expect(shown({ state: "failing", since: 5, connection: "failed" })).toBe(
      "Refresh failed. Check the API auth if it keeps failing",
    );
  });

  it("cuts a long label with its full text on hover", () => {
    const status = { state: "failing", since: 5, connection: "failed" };
    const w = mount(AssistantToolsetStatus, { props: { row: rowWith(status) } });
    const tag = w.find('[data-test="ai-toolset-vendor-status"]');
    expect(tag.find('[data-test="o-truncated-text"]').text()).toBe(shown(status));
  });

  it("labels a missing sign-in over the health the list would show", () => {
    expect(
      shown({
        state: "failing",
        since: 5,
        last_error: "reconnect required",
        connection: "reconnect_required",
      }),
    ).toBe("Reconnect required");
    // A disconnected toolset reads as the form says, not as never used.
    expect(shown({ state: "never_used", connection: "not_connected" })).toBe("Not connected");
    expect(shown({ state: "ok", connection: "not_connected" })).toBe("Not connected");
  });

  it("keeps OK, the never-used state and disabled as they were", () => {
    expect(shown({ state: "ok", connection: "ok" })).toBe("OK");
    expect(shown({ state: "never_used" })).toBe("Never used");
    expect(shown({ state: "disabled", connection: "failed" }, false)).toBe("Disabled");
  });

  it("shows no last error under a refresh state", () => {
    const w = mount(AssistantToolsetStatus, {
      props: {
        row: rowWith({
          state: "failing",
          since: 5,
          last_error: "renewing the connection failed",
          connection: "failed",
        }),
      },
    });
    expect(w.find('[data-test="ai-toolset-vendor-last-error"]').exists()).toBe(false);
  });
});
