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
import { defineComponent } from "vue";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import { resetListViewState } from "@/composables/useListViewState";
import store from "@/test/unit/helpers/store";
import { defaultListState, type IncidentListState } from "./incidentListState";
import {
  useIncidentListFilters,
  type IncidentListFiltersApi,
  type SavedIncidentList,
} from "./useIncidentListFilters";

let router: Router;
let filters: IncidentListFiltersApi;
let wrapper: VueWrapper;

const page = { template: "<div />" };
const query = () => router.currentRoute.value.query;
const saved = () => store.state.incidents.incidents as SavedIncidentList;

const save = (state: Partial<IncidentListState>, pageNumber = 1, org = "default") =>
  store.commit("incidents/setIncidents", {
    filters: { ...defaultListState(), ...state },
    previousView: "active",
    pagination: { page: pageNumber, rowsPerPage: 20 },
    organizationIdentifier: org,
  });

async function open(path = "/incidents") {
  await router.push(path);
  const Host = defineComponent({
    setup() {
      filters = useIncidentListFilters();
      return () => null;
    },
  });
  wrapper = mount(Host, { global: { plugins: [store, router] } });
  await flushPromises();
}

describe("useIncidentListFilters", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetListViewState();
    store.commit("incidents/resetIncidents");
    store.state.selectedOrganization = {
      ...store.state.selectedOrganization,
      identifier: "default",
    };
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/incidents", name: "incidentList", component: page },
        { path: "/incidents/:id", name: "incidentDetail", component: page },
      ],
    });
  });
  afterEach(() => wrapper?.unmount());

  it("starts on Active, page 1, with a plain URL", async () => {
    await open();
    expect(filters.state.value).toEqual(defaultListState());
    expect(filters.page.value).toBe(1);
    expect(query()).toEqual({});
  });

  it("writes every change to the URL and the store, back on page 1", async () => {
    await open("/incidents?org_identifier=default");
    filters.setPage(4);
    filters.update({ severity: ["P1"], q: "cpu" });
    await flushPromises();

    expect(filters.page.value).toBe(1);
    expect(query()).toEqual({ org_identifier: "default", severity: "P1", q: "cpu" });
    expect(saved().filters.severity).toEqual(["P1"]);
  });

  it("a link replaces the saved filters and starts on page 1", async () => {
    save({ view: "resolved", severity: ["P4"], q: "old" }, 7);
    await open("/incidents?status=open&owner=none");

    expect(filters.state.value).toEqual({ ...defaultListState(), view: "open", owner: "none" });
    expect(filters.page.value).toBe(1);
  });

  it("the way back from an incident restores filters and page", async () => {
    save({ view: "resolved", q: "disk" }, 3);
    await open("/incidents?status=resolved&q=disk");
    expect(filters.page.value).toBe(3);

    wrapper.unmount();
    await open("/incidents");
    expect(filters.state.value.q).toBe("disk");
    expect(filters.page.value).toBe(3);
    expect(query()).toEqual({ status: "resolved", q: "disk" });
  });

  it("does not carry another organization's filters over", async () => {
    save({ q: "other org" }, 5, "another");
    await open();
    expect(filters.state.value.q).toBe("");
    expect(filters.page.value).toBe(1);
  });

  it("applies a link followed while the list is open", async () => {
    await open("/incidents?status=resolved");
    filters.setPage(2);
    await router.push("/incidents?severity=P2");
    await flushPromises();

    expect(filters.state.value).toEqual({ ...defaultListState(), severity: ["P2"] });
    expect(filters.page.value).toBe(1);
  });

  it("applies a Command K status pick and drops its nonce, on arrival and while open", async () => {
    await open("/incidents?status=open&palette_intent=n1&org_identifier=default");
    expect(filters.state.value.view).toBe("open");
    expect(query()).toEqual({ status: "open", org_identifier: "default" });

    await router.push("/incidents?status=resolved&palette_intent=n2&org_identifier=default");
    await flushPromises();
    expect(filters.state.value.view).toBe("resolved");
    expect(query()).toEqual({ status: "resolved", org_identifier: "default" });

    await router.push("/incidents?status=resolved&palette_intent=n3&org_identifier=default");
    await flushPromises();
    expect(filters.state.value.view).toBe("resolved");
    expect(query()).toEqual({ status: "resolved", org_identifier: "default" });
  });

  it("keeps the filters when the same page is opened without any", async () => {
    await open("/incidents?q=disk");
    await router.push("/incidents");
    await flushPromises();

    expect(filters.state.value.q).toBe("disk");
    expect(query()).toEqual({ q: "disk" });
  });

  it("two quick changes both survive their URL writes", async () => {
    await open();
    filters.update({ q: "a" });
    filters.update({ severity: ["P1"] });
    await flushPromises();

    expect(filters.state.value).toMatchObject({ q: "a", severity: ["P1"] });
    expect(query()).toEqual({ q: "a", severity: "P1" });
  });

  it("does not rewrite the page the reader went to", async () => {
    await open();
    await router.push("/incidents/1?tab=logs");
    filters.update({ q: "late" });
    await flushPromises();

    expect(router.currentRoute.value.fullPath).toBe("/incidents/1?tab=logs");
  });

  it("Recurring goes back to the view it came from", async () => {
    await open();
    filters.setView("resolved");
    filters.toggleRecurring();
    await flushPromises();
    expect(query()).toEqual({ view: "recurring" });

    filters.toggleRecurring();
    expect(filters.state.value.view).toBe("resolved");
  });

  it("another view drops the severities and brings back its own sort", async () => {
    await open();
    filters.setSort({ field: "opened", order: "asc" });
    filters.update({ severity: ["P1"], owner: "me" });

    filters.setView("resolved");
    expect(filters.state.value).toMatchObject({
      severity: [],
      owner: "me",
      sort: { field: "severity" },
    });
    filters.setView("active");
    expect(filters.state.value.sort).toEqual({ field: "opened", order: "asc" });
  });

  it("Clear keeps the search text; the empty state's Clear does not", async () => {
    await open("/incidents?q=cpu&severity=P1&owner=me");
    filters.clearFilters();
    expect(filters.state.value).toEqual({ ...defaultListState(), q: "cpu" });

    filters.clearAll();
    expect(filters.state.value).toEqual(defaultListState());
  });

  it("remembers the page size and starts it on page 1", async () => {
    await open();
    filters.setPage(3);
    filters.setPageSize(50);
    expect(filters.page.value).toBe(1);

    wrapper.unmount();
    await open();
    expect(filters.pageSize.value).toBe(50);
  });
});
