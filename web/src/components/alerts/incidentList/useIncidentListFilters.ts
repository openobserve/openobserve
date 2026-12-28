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

import { computed, onUnmounted, ref, shallowRef, watch } from "vue";
import { useRoute, useRouter, type LocationQuery } from "vue-router";
import { useStore } from "vuex";
import { useListViewState } from "@/composables/useListViewState";
import {
  CLEARED_FILTERS,
  changeListState,
  defaultListState,
  defaultSort,
  hasFilters,
  hasListParams,
  listSignature,
  parseListQuery,
  withListQuery,
  type IncidentListSort,
  type IncidentListState,
  type IncidentView,
} from "./incidentListState";

const DEFAULT_PAGE_SIZE = 20;

/** What the store keeps so the way back from an incident lands on the same rows. */
export interface SavedIncidentList {
  filters: IncidentListState;
  /** Where turning Recurring off returns to. */
  previousView: IncidentView;
  pagination: { page: number; rowsPerPage: number };
  organizationIdentifier: string;
}

/**
 * The list's filters, sort and page. The URL holds the filters, so a link and a reload keep them;
 * the store holds the same plus the page for the way back from an incident.
 */
export function useIncidentListFilters() {
  const store = useStore();
  const route = useRoute();
  const router = useRouter();
  const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
  const listRoute = route.name;

  const viewState = useListViewState("incidents", {
    pageSize: DEFAULT_PAGE_SIZE,
    sorts: {} as Partial<Record<IncidentView, IncidentListSort>>,
  });
  const pageSize = ref(viewState.pageSize);
  const page = ref(1);
  const state = shallowRef<IncidentListState>(defaultListState());
  const previousView = ref<IncidentView>("active");

  // Signatures of our own URL writes in flight; anything else on the route is somebody's link.
  const ownWrites = new Map<string, number>();
  let active = true;
  onUnmounted(() => (active = false));

  const save = () => {
    const saved: SavedIncidentList = {
      filters: state.value,
      previousView: previousView.value,
      pagination: { page: page.value, rowsPerPage: pageSize.value },
      organizationIdentifier: org.value,
    };
    void store.dispatch("incidents/setIncidents", saved);
  };

  /** Without the nonce of a Command K pick, which has done its work once the filters are read. */
  const ownQuery = () => {
    const { palette_intent: _intent, ...query } = route.query;
    return withListQuery(query, state.value);
  };

  const signatureOf = (query: LocationQuery) => listSignature(parseListQuery(query));

  const writeUrl = async () => {
    if (!active || route.name !== listRoute) return;
    const signature = listSignature(state.value);
    ownWrites.set(signature, (ownWrites.get(signature) ?? 0) + 1);
    try {
      await router.replace({ query: ownQuery() });
    } finally {
      const left = (ownWrites.get(signature) ?? 1) - 1;
      if (left) ownWrites.set(signature, left);
      else ownWrites.delete(signature);
    }
  };

  const restore = () => {
    const saved = store.state.incidents?.incidents as Partial<SavedIncidentList> | undefined;
    const usable = saved?.filters && saved.organizationIdentifier === org.value ? saved : null;
    const linked = hasListParams(route.query) ? parseListQuery(route.query) : null;
    if (linked) state.value = linked;
    else if (usable?.filters) state.value = usable.filters;
    if (usable?.previousView) previousView.value = usable.previousView;
    // A link that differs from the saved filters shows other rows, so its page starts over.
    const sameRows =
      !!usable?.filters && listSignature(usable.filters) === listSignature(state.value);
    if (sameRows) page.value = Math.max(1, usable?.pagination?.page ?? 1);
    save();
    void writeUrl();
  };
  restore();

  const update = (patch: Partial<IncidentListState>) => {
    state.value = changeListState(state.value, patch);
    page.value = 1;
    save();
    void writeUrl();
  };

  const setView = (view: IncidentView) => {
    if (view === state.value.view) return;
    if (state.value.view !== "recurring") previousView.value = state.value.view;
    // Every view starts on all severities, as the status tabs always did.
    update({ view, severity: [], sort: viewState.sorts[view] ?? defaultSort(view) });
  };

  const toggleRecurring = () =>
    setView(state.value.view === "recurring" ? previousView.value : "recurring");

  const setSort = (sort: IncidentListSort) => {
    viewState.sorts = { ...viewState.sorts, [state.value.view]: sort };
    update({ sort });
  };

  const clearFilters = () => update(CLEARED_FILTERS);
  /** The empty state's way out: the search text goes too. */
  const clearAll = () => update({ ...CLEARED_FILTERS, q: "" });

  const setPage = (next: number) => {
    page.value = next;
    save();
  };
  const setPageSize = (size: number) => {
    pageSize.value = size;
    viewState.pageSize = size;
    setPage(1);
  };

  // Synchronous, so a write of ours is still known when the route takes it.
  watch(
    () => route.query,
    (query) => {
      if (!active || route.name !== listRoute) return;
      const signature = signatureOf(query);
      const picked = query.palette_intent !== undefined;
      if (ownWrites.has(signature) || signature === listSignature(state.value)) {
        if (picked) void writeUrl();
        return;
      }
      if (!hasListParams(query)) {
        void writeUrl();
        return;
      }
      state.value = parseListQuery(query);
      page.value = 1;
      save();
      if (picked) void writeUrl();
    },
    { flush: "sync" },
  );

  return {
    org,
    state,
    page,
    pageSize,
    filtered: computed(() => hasFilters(state.value)),
    update,
    setView,
    toggleRecurring,
    setSort,
    clearFilters,
    clearAll,
    setPage,
    setPageSize,
    save,
  };
}
