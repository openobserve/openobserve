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
import store from "@/test/unit/helpers/store";
import security from "@/services/security";

vi.mock("@/services/security", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/security")>());
});

import SecurityAuditPanel from "./SecurityAuditPanel.vue";

let wrapper: VueWrapper | null = null;

const page = (over: Record<string, unknown> = {}) => ({
  data: { audit_enabled: true, start_time: 1, end_time: 2, events: [], ...over },
});

const mountPanel = async () => {
  wrapper = mount(SecurityAuditPanel, { global: { provide: { store }, plugins: [store] } });
  await flushPromises();
  return wrapper;
};

beforeEach(() => {
  vi.mocked(security.getAudit).mockReset();
});
afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe("SecurityAuditPanel", () => {
  it("says the change log failed to load instead of showing an empty log, and retries", async () => {
    vi.mocked(security.getAudit).mockRejectedValue(
      Object.assign(new Error("boom"), { response: { status: 500, data: {} } }),
    );
    const w = await mountPanel();
    expect(w.find('[data-test="o2-table-error"]').exists()).toBe(true);
    expect(w.text()).not.toContain("Nothing has changed");
    expect(w.findComponent({ name: "SecurityPanel" }).props("count")).toBeNull();
    const calls = vi.mocked(security.getAudit).mock.calls.length;
    let release!: () => void;
    vi.mocked(security.getAudit).mockImplementation(
      (() =>
        new Promise((resolve) => {
          release = () => resolve(page({ events: [] }));
        })) as never,
    );
    await w.find('[data-test="o2-table-error-retry-btn"]').trigger("click");
    await flushPromises();
    expect(w.findComponent({ name: "SecurityPanel" }).props("count")).toBeNull();
    release();
    await flushPromises();
    expect(vi.mocked(security.getAudit).mock.calls.length).toBeGreaterThan(calls);
    expect(w.find('[data-test="o2-table-error"]').exists()).toBe(false);
  });

  it("lists who changed what", async () => {
    vi.mocked(security.getAudit).mockResolvedValue(
      page({
        events: [
          {
            timestamp: 1_700_000_000_000_000,
            user_email: "mallory@example.com",
            method: "PATCH",
            path: "v2/default/alerts/2abc/enable",
            query: "value=false",
            status_code: 200,
            category: "detection",
            body: "",
          },
        ],
      }) as never,
    );
    const w = await mountPanel();
    const table = w.find('[data-test="security-audit-table"]');
    expect(table.text()).toContain("mallory@example.com");
    expect(table.text()).toContain("v2/default/alerts/2abc/enable");
    expect(table.text()).toContain("Turned off");
    expect(table.text()).toContain("Detection");
    // Rows hold nothing focusable, so the scroller itself must take the keyboard.
    expect(table.get('[data-test="o2-table-scroll-container"]').attributes("tabindex")).toBe("0");
  });

  it("shows a refused write as Refused with its status code, never as a change", async () => {
    const event = {
      timestamp: 1_700_000_000_000_000,
      user_email: "eve@example.com",
      path: "default/security/sources/web/include",
      query: "",
      category: "source",
      body: "",
    };
    vi.mocked(security.getAudit).mockResolvedValue(
      page({
        events: [
          { ...event, method: "POST", status_code: 403, action: null, verb: "refused" },
          { ...event, method: "POST", status_code: 200, action: "update", verb: "changed" },
        ],
      }) as never,
    );
    const w = await mountPanel();
    const refused = w.findAll('[data-test="security-audit-refused"]');
    expect(refused).toHaveLength(1);
    expect(refused[0].text()).toBe("Refused (403)");
    const table = w.find('[data-test="security-audit-table"]').text();
    expect(table).toContain("Changed");
    expect(table).not.toContain("Created");
  });

  it("turns pages on the server and asks for reads only when switched on", async () => {
    vi.mocked(security.getAudit).mockResolvedValue(page({ total: 120 }) as never);
    const w = await mountPanel();
    expect(security.getAudit).toHaveBeenLastCalledWith(expect.any(String), {
      from: 0,
      size: 50,
      includeReads: false,
    });
    w.findComponent({ name: "OTable" }).vm.$emit("pagination-change", { page: 3, size: 50 });
    await flushPromises();
    expect(security.getAudit).toHaveBeenLastCalledWith(expect.any(String), {
      from: 100,
      size: 50,
      includeReads: false,
    });
    w.findComponent({ name: "OSwitch" }).vm.$emit("update:modelValue", true);
    await flushPromises();
    expect(security.getAudit).toHaveBeenLastCalledWith(expect.any(String), {
      from: 0,
      size: 50,
      includeReads: true,
    });
  });

  it("says so when the deployment keeps no audit trail", async () => {
    vi.mocked(security.getAudit).mockResolvedValue(page({ audit_enabled: false }) as never);
    const w = await mountPanel();
    expect(w.find('[data-test="security-audit-disabled"]').exists()).toBe(true);
    expect(w.find('[data-test="security-audit-table"]').exists()).toBe(false);
  });
});
