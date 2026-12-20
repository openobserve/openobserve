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

import { describe, expect, it, vi } from "vitest";
import { defineComponent, h, ref, type MaybeRefOrGetter } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";

const { list, follow, toast, loads } = vi.hoisted(() => ({
  list: vi.fn(),
  follow: vi.fn(),
  toast: vi.fn(),
  loads: { count: 0 },
}));
vi.mock("@/services/incidents", () => ({ default: { list } }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast }));
vi.mock("@/components/ai-assistant/shell/rcaFollow", () => {
  loads.count += 1;
  return { useRcaFollow: () => ({ follow }) };
});

import { rcaSummary } from "@/test/unit/fixtures/rcaThread";
import { useAlertRcaFollow } from "./useAlertRcaFollow";

const host = (use = useAlertRcaFollow, org: MaybeRefOrGetter<string> = "default") => {
  let api!: ReturnType<typeof useAlertRcaFollow>;
  mount(
    defineComponent({
      setup() {
        api = use(org);
        return () => h("div");
      },
    }),
    { global: { plugins: [[VueQueryPlugin, { queryClient: new QueryClient() }]] } },
  );
  return () => api;
};

const oneIncident = () =>
  list.mockResolvedValue({
    data: {
      total: 1,
      incidents: [
        {
          id: "inc-1",
          created_at: 1,
          rca: rcaSummary({ run_id: "run-1" }),
          alert_groups: [{ alert_id: "a1", alert_name: "checkout 5xx", count: 3 }],
        },
      ],
    },
  });

describe("useAlertRcaFollow", () => {
  it("follows the run of the open incident an alert fired into; other alerts have none", async () => {
    oneIncident();
    const api = host();
    await flushPromises();
    // The assistant follow module is not loaded until an alert is followed.
    expect(loads.count).toBe(0);

    expect(list).toHaveBeenCalledWith("default", "open", 50, 0);
    expect(api().runFor("a1")).toEqual({ incidentId: "inc-1", runId: "run-1" });
    expect(api().runFor("a2")).toBeNull();
    api().followAlert("a1");
    await flushPromises();
    expect(loads.count).toBe(1);
    expect(follow).toHaveBeenCalledWith(
      { org: "default", incidentId: "inc-1", runId: "run-1" },
      null,
    );
    api().followAlert("a2");
    await flushPromises();
    expect(follow).toHaveBeenCalledTimes(1);
    expect(toast).not.toHaveBeenCalled();
  });

  it("drops a follow when the org changes while the follow module downloads", async () => {
    follow.mockClear();
    oneIncident();
    const org = ref("default");
    const api = host(useAlertRcaFollow, org);
    await flushPromises();
    api().followAlert("a1");
    org.value = "other";
    await flushPromises();
    expect(follow).not.toHaveBeenCalled();
  });

  it("shows an error toast when the follow module fails to load, and the list keeps working", async () => {
    follow.mockClear();
    toast.mockClear();
    vi.resetModules();
    vi.doMock("@/components/ai-assistant/shell/rcaFollow", () => {
      throw new Error("Failed to fetch dynamically imported module");
    });
    const fresh = await import("./useAlertRcaFollow");
    oneIncident();
    const api = host(fresh.useAlertRcaFollow);
    await flushPromises();

    expect(() => api().followAlert("a1")).not.toThrow();
    await flushPromises();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    expect(follow).not.toHaveBeenCalled();
    expect(api().runFor("a1")).toEqual({ incidentId: "inc-1", runId: "run-1" });
    vi.doUnmock("@/components/ai-assistant/shell/rcaFollow");
  });
});
