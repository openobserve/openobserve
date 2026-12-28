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

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, ref } from "vue";
import { queryClient } from "@/composables/query/queryClient";
import incidentInsights from "@/services/incidentInsights";
import incidents, { type Incident } from "@/services/incidents";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { rcaSummary } from "@/test/unit/fixtures/rcaThread";
import { changeListState, defaultListState, type IncidentListState } from "./incidentListState";
import { LIVE_POLL_MS, useIncidentListData } from "./useIncidentListData";

const listPage = vi.spyOn(incidents, "listPage");
const recurring = vi.spyOn(incidentInsights, "recurring");

const row = (id: string, over: Partial<Incident> = {}) => ({ id, rca: null, ...over }) as Incident;
const answer = (rows: Incident[], over: object = {}) =>
  axiosReply({
    incidents: rows,
    total: rows.length,
    severity_counts: { P1: rows.length },
    ...over,
  });

const state = ref<IncidentListState>(defaultListState());
const page = ref(1);
const pageSize = ref(20);
let data: ReturnType<typeof useIncidentListData>;
let wrapper: VueWrapper;

const open = async () => {
  const Host = defineComponent({
    setup() {
      data = useIncidentListData({
        org: ref("default"),
        state,
        page,
        pageSize,
        setPage: (next) => (page.value = next),
      });
      return () => null;
    },
  });
  wrapper = mount(Host);
  await flushPromises();
};
const lastRequest = () => listPage.mock.calls.at(-1)?.[1];

describe("useIncidentListData", () => {
  beforeEach(() => {
    queryClient.clear();
    listPage.mockReset();
    recurring.mockReset();
    state.value = defaultListState();
    page.value = 1;
    pageSize.value = 20;
  });
  afterEach(() => {
    wrapper?.unmount();
    vi.useRealTimers();
  });

  it("reads one page for the filters and shows the server's total and counts", async () => {
    listPage.mockResolvedValue(answer([row("1")], { total: 2000, labels_cut: true }));
    await open();

    expect(listPage).toHaveBeenCalledWith("default", {
      status: ["open", "acknowledged"],
      sort: "severity",
      order: "asc",
      limit: 20,
      offset: 0,
    });
    expect(data.total.value).toBe(2000);
    expect(data.severityCounts.value).toEqual({ P1: 1 });
    expect(data.labelsCut.value).toBe(true);
    expect(data.unsupported.value).toBe(false);
  });

  it("asks the server again for another page or filter", async () => {
    listPage.mockResolvedValue(answer([row("1")], { total: 100 }));
    await open();
    page.value = 3;
    state.value = changeListState(state.value, { severity: ["P1"] });
    await flushPromises();

    expect(lastRequest()).toMatchObject({ severity: ["P1"], offset: 40 });
  });

  it("keeps the last update time while another filter loads, so the refresh button stays put", async () => {
    listPage.mockResolvedValue(answer([row("1")]));
    await open();
    const before = data.lastUpdatedAt.value;
    expect(before).toBeGreaterThan(0);

    let reply!: (value: ReturnType<typeof answer>) => void;
    listPage.mockReturnValue(new Promise((resolve) => (reply = resolve)));
    state.value = changeListState(state.value, { severity: ["P2"] });
    await flushPromises();
    expect(data.loading.value).toBe(true);
    expect(data.lastUpdatedAt.value).toBe(before);

    reply(answer([]));
    await flushPromises();
    expect(data.loading.value).toBe(false);
    expect(data.lastUpdatedAt.value).toBeGreaterThanOrEqual(before);
  });

  describe("an older server", () => {
    beforeEach(() => {
      listPage.mockResolvedValue(axiosReply({ incidents: [row("1")], total: 1 }));
    });

    it("is noticed by the missing counts, and no filter is sent or shown as applied", async () => {
      state.value = changeListState(state.value, { severity: ["P1"], q: "cpu" });
      await open();

      expect(data.unsupported.value).toBe(true);
      expect(lastRequest()).toEqual({ limit: 20, offset: 0 });
      expect(data.shown.value).toMatchObject({ view: "all", severity: [], q: "" });
      expect(data.severityCounts.value).toBeNull();
    });

    it("still filters by the one status it knows", async () => {
      state.value = changeListState(state.value, { view: "resolved" });
      await open();
      expect(lastRequest()).toEqual({ status: ["resolved"], limit: 20, offset: 0 });
    });

    it("is noticed by a 404 when a link opens Recurring first", async () => {
      recurring.mockRejectedValue({ response: { status: 404 } });
      state.value = changeListState(state.value, { view: "recurring" });
      await open();

      expect(data.unsupported.value).toBe(true);
      expect(data.rows.value).toHaveLength(1);
    });
  });

  it("a 404 of Recurring on a server that has the filters stays an error", async () => {
    listPage.mockResolvedValue(answer([row("1")]));
    recurring.mockRejectedValue({ response: { status: 404 } });
    await open();
    state.value = changeListState(state.value, { view: "recurring" });
    await flushPromises();

    expect(data.unsupported.value).toBe(false);
    expect(data.failed.value).toBe(true);
  });

  it("turns recurring groups into rows", async () => {
    recurring.mockResolvedValue(
      axiosReply({
        groups: [{ incident: row("9"), count: 12, opening_alert_id: "a", last_cause: null }],
        total: 1,
      }),
    );
    state.value = changeListState(state.value, { view: "recurring" });
    await open();

    expect(data.rows.value).toEqual([
      {
        id: "9",
        rca: null,
        recurring: { count: 12, opening_alert_id: "a", last_cause: null },
      },
    ]);
    expect(listPage).not.toHaveBeenCalled();
  });

  it("shows Recurring's own counts and label note, and lets it be ordered", async () => {
    listPage.mockResolvedValue(answer([row("1")]));
    recurring.mockResolvedValue(
      axiosReply({ groups: [], total: 0, severity_counts: { P2: 3 }, labels_cut: true }),
    );
    await open();
    expect(data.severityCounts.value).toEqual({ P1: 1 });
    state.value = changeListState(state.value, { view: "recurring" });
    await flushPromises();
    expect(data.severityCounts.value).toEqual({ P2: 3 });
    expect(data.labelsCut.value).toBe(true);
    expect(data.sortable.value).toBe(true);
  });

  it("claims no counts and no order for a server that sends Recurring without counts", async () => {
    listPage.mockResolvedValue(answer([row("1")]));
    recurring.mockResolvedValue(axiosReply({ groups: [], total: 0 }));
    await open();
    state.value = changeListState(state.value, { view: "recurring" });
    await flushPromises();
    expect(data.severityCounts.value).toBeNull();
    expect(data.sortable.value).toBe(false);
    expect(data.labelsCut.value).toBe(false);
  });

  it("goes to the last page that exists when rows left the current one", async () => {
    listPage.mockImplementation(async (_org, query) =>
      query?.offset ? answer([], { total: 25 }) : answer([row("1")], { total: 25 }),
    );
    page.value = 5;
    await open();
    expect(page.value).toBeLessThanOrEqual(2);
  });

  it("tells no access from a failed read, and a failed refresh keeps its rows", async () => {
    listPage.mockResolvedValue(answer([row("1")]));
    await open();
    listPage.mockRejectedValue({ response: { status: 500 } });
    await data.refetch();
    expect(data.failed.value).toBe(false);
    expect(data.rows.value).toHaveLength(1);
    wrapper.unmount();

    queryClient.clear();
    listPage.mockRejectedValue({ response: { status: 403 } });
    await open();
    expect(data.forbidden.value).toBe(true);
    expect(data.failed.value).toBe(false);
  });

  it.each([
    ["a live analysis", "running", 2],
    ["no live analysis", "completed", 1],
  ] as const)("with %s on the page it reads %s rows %i time(s)", async (_name, state, calls) => {
    vi.useFakeTimers();
    listPage.mockResolvedValue(answer([row("1", { rca: rcaSummary({ state }) })]));
    await open();
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS + 100);
    expect(listPage).toHaveBeenCalledTimes(calls);
  });

  it("looks for incidents of other views only when a plain view is empty", async () => {
    listPage.mockImplementation(async (_org, query) =>
      query?.status ? answer([]) : answer([row("1")], { total: 40 }),
    );
    await open();
    expect(lastRequest()).toEqual({ limit: 1, offset: 0 });
    expect(data.hasOtherIncidents.value).toBe(true);
  });
});
