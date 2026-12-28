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
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { queryClient } from "@/composables/query/queryClient";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";

vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { listRuns: vi.fn(), getSummary: vi.fn(), declineRun: vi.fn() },
  });
});
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: vi.fn(() => () => {}),
}));

import autoresolve, {
  type AutoResolveRunQuery,
  type AutoResolveRunRow,
} from "@/services/autoresolve";
import AutoResolveRunsTable from "./AutoResolveRunsTable.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { autoresolveRefusal } from "@/test/unit/helpers/alertAutoResolve";

const service = vi.mocked(autoresolve);

// The goal cell links to the run page, which the shared test router does not declare.
router.addRoute({
  name: "autoresolveRun",
  path: "/autoresolve/runs/:id",
  component: { render: () => null },
});

const run = (id: string): AutoResolveRunRow => ({
  id,
  goal: `Goal ${id}`,
  state: "worked",
  trigger: {
    kind: "person",
    label: "Started by ana@example.com",
    by: "ana@example.com",
    alert_id: null,
  },
  requester: "ana@example.com",
  connections: [{ id: "c1", name: "Code host" }],
  created_at_us: 1_700_000_000_000_000,
  ended_at_us: 1_700_000_600_000_000,
  cant_fix: false,
  plans_refused: false,
  no_longer_needed: false,
});

let wrapper: VueWrapper | undefined;

const rows = () =>
  wrapper!
    .findAll("[data-test]")
    .filter((el) => /^o2-table-row-\d+$/.test(el.attributes("data-test") ?? ""));

afterEach(() => {
  wrapper?.unmount();
  queryClient.clear();
  vi.clearAllMocks();
});

describe("AutoResolveRunsTable", () => {
  it("requests page 2 with the filters and shows the pager's count for one run", async () => {
    service.getSummary.mockResolvedValue(
      axiosReply({
        connections: [{ id: "c1", name: "Code host", can_approve: true }],
        region: "",
        triggers_fire_here: true,
      }),
    );
    // Page 1 holds two runs, not 25: every filter change re-renders its rows, and none of them is checked.
    service.listRuns.mockImplementation(async (_org: string, q: AutoResolveRunQuery) =>
      axiosReply(
        q.page === 2
          ? { runs: [{ ...run("r-26"), state: "no_change", cant_fix: true }], total: 26 }
          : { runs: [run("r-0"), run("r-1")], total: 26 },
      ),
    );
    wrapper = mount(AutoResolveRunsTable, {
      props: { org: "default" },
      attachTo: document.body,
      global: { plugins: [i18n, store, router], provide: { store } },
    });
    await flushPromises();

    const [startedBy, connection] = wrapper.findAllComponents(OSelect);
    wrapper.findComponent(OSearchInput).vm.$emit("update:modelValue", "checkout");
    wrapper.findComponent(OToggleGroup).vm.$emit("update:modelValue", "waiting");
    startedBy.vm.$emit("update:modelValue", "me");
    connection.vm.$emit("update:modelValue", "c1");
    const next = () => wrapper!.find('[data-test="o2-table-next-page-btn"]');
    await vi.waitFor(() => {
      expect(service.listRuns).toHaveBeenLastCalledWith(
        "default",
        expect.objectContaining({ connection: "c1" }),
      );
      expect(next().attributes("disabled")).toBeUndefined();
    });
    await next().trigger("click");
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    expect(rows()[0].text()).toContain(i18n.global.t("autoresolve.state.cantFix"));

    expect(service.listRuns).toHaveBeenLastCalledWith(
      "default",
      expect.objectContaining({
        page: 2,
        page_size: 25,
        q: "checkout",
        state: ["waiting_approval"],
        requester: store.state.userInfo.email,
        connection: "c1",
        from_us: expect.any(Number),
      }),
    );
    const { t } = i18n.global;
    await vi.waitFor(() =>
      expect(
        wrapper!.find('[data-test="o2-table-pagination-info"]').text().replace(/\s+/g, " "),
      ).toBe(`${t("search.showing")} 26 - 26 ${t("search.of")} 26`),
    );
  });

  it("the Live filter also finds a run that waits for the incident's analysis", async () => {
    service.getSummary.mockResolvedValue(
      axiosReply({ connections: [], region: "", triggers_fire_here: true }),
    );
    service.listRuns.mockResolvedValue(
      axiosReply({
        runs: [{ ...run("r-1"), state: "waiting_analysis", ended_at_us: null }],
        total: 1,
      }),
    );
    wrapper = mount(AutoResolveRunsTable, {
      props: { org: "default" },
      attachTo: document.body,
      global: { plugins: [i18n, store, router], provide: { store } },
    });
    await flushPromises();

    wrapper.findComponent(OToggleGroup).vm.$emit("update:modelValue", "live");
    await vi.waitFor(() =>
      expect(service.listRuns).toHaveBeenLastCalledWith(
        "default",
        expect.objectContaining({
          state: ["waiting_analysis", "investigating", "proceeding", "checking"],
        }),
      ),
    );
    expect(rows()[0].text()).toContain(i18n.global.t("autoresolve.state.waitingAnalysis"));
  });

  describe("Cancel on a row", () => {
    const waiting: AutoResolveRunRow = {
      ...run("r-wait"),
      state: "waiting_analysis",
      ended_at_us: null,
    };
    const cancel = (id: string) => wrapper!.find(`[data-test="autoresolve-runs-cancel-${id}"]`);
    const mountRuns = async (props: { compact?: boolean; autoresolveId?: string } = {}) => {
      service.getSummary.mockResolvedValue(
        axiosReply({ connections: [], region: "", triggers_fire_here: true }),
      );
      wrapper = mount(AutoResolveRunsTable, {
        props: { org: "default", ...props },
        attachTo: document.body,
        global: { plugins: [i18n, store, router], provide: { store } },
      });
      await flushPromises();
    };

    it("ends a run that waits for the incident's analysis and reads the list again; no other state has it", async () => {
      let cancelled = false;
      service.listRuns.mockImplementation(async () =>
        axiosReply({
          runs: [
            cancelled
              ? { ...waiting, state: "declined", ended_at_us: waiting.created_at_us + 1 }
              : waiting,
            { ...run("r-live"), state: "investigating", ended_at_us: null },
            { ...run("r-ask"), state: "waiting_approval", ended_at_us: null },
            run("r-done"),
          ],
          total: 4,
        }),
      );
      service.declineRun.mockImplementation(async () => {
        cancelled = true;
        return axiosReply(undefined);
      });
      await mountRuns();

      expect(cancel("r-wait").attributes("aria-label")).toBe("Cancel");
      for (const id of ["r-live", "r-ask", "r-done"]) expect(cancel(id).exists()).toBe(false);

      await cancel("r-wait").trigger("click");
      await vi.waitFor(() =>
        expect(rows()[0].text()).toContain(i18n.global.t("autoresolve.state.declined")),
      );
      expect(service.declineRun.mock.calls).toEqual([["default", "r-wait", null, undefined]]);
      expect(cancel("r-wait").exists()).toBe(false);
    });

    it("someone who may not approve reads the server's sentence", async () => {
      const refused = "Only someone who may approve changes through the Code host MCP can do this.";
      service.listRuns.mockResolvedValue(axiosReply({ runs: [waiting], total: 1 }));
      service.declineRun.mockRejectedValue(autoresolveRefusal(403, refused));
      await mountRuns();

      await cancel("r-wait").trigger("click");
      await vi.waitFor(() =>
        expect(toast).toHaveBeenCalledWith({ variant: "error", message: refused }),
      );
      expect(cancel("r-wait").exists()).toBe(true);
    });

    it("a saved AutoResolve's own runs offer it on each waiting run", async () => {
      service.listRuns.mockResolvedValue(
        axiosReply({ runs: [waiting, { ...waiting, id: "r-wait-2" }, run("r-done")], total: 3 }),
      );
      await mountRuns({ compact: true, autoresolveId: "s1" });

      expect(cancel("r-wait").exists()).toBe(true);
      expect(cancel("r-wait-2").exists()).toBe(true);
      expect(cancel("r-done").exists()).toBe(false);
    });
  });
});
