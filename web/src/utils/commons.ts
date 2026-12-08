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

//Dashboard Manipulation Functions

import {
  dashboardsByFolderQuery,
  toSearchHit,
  type DashboardSearchHit,
} from "@/services/dashboards.queries";
import { foldersQuery } from "@/services/common.queries";
import { dashboardKeys } from "@/services/dashboards.querykeys";
import { folderKeys } from "@/services/common.querykeys";
import { reportKeys } from "@/services/reports.querykeys";
import { queryClient } from "@/composables/query/queryClient";
import { fetchInto } from "@/composables/query/fetchInto";
import { dropDashboardPanelCache, dropPanelCache } from "@/composables/dashboard/usePanelCache";
import dashboardService from "../services/dashboards";
import { subtractRelativeTime } from "@/utils/date";
import {
  CURRENT_DASHBOARD_SCHEMA_VERSION,
  convertDashboardSchemaVersion,
} from "./dashboard/convertDashboardSchemaVersion";
import { same } from "./dashboard/saveConflict";
import { normalizeReservedTimestampAlias } from "./dashboard/timestampAliasRewrite";
import commonService, { type Folder } from "../services/common";
import { gt, type TranslateFn } from "@/types/i18n";
import { findPanelById } from "./dashboard/findPanel";
import { deletePanelDraftsFor } from "@/composables/dashboard/usePanelDraft";
import { deleteEditorDraftsFor } from "@/utils/drafts/editorDraftStore";
import { toRaw, type Ref } from "vue";
import { dashboardSaveConflictState } from "@/composables/dashboard/dashboardSaveConflictState";
import { pruneAnnotationSourcePanels } from "@/utils/dashboard/pruneAnnotationSourcePanels";
import {
  getReferencedVariableNames,
  getVariablesReferencedInQueries,
} from "@/utils/dashboard/variables/variablesUtils";
import { buildVariablesDependencyGraph } from "@/utils/dashboard/variables/variablesDependencyUtils";

let moment: any;
let momentInitialized = false;

export interface LoadedDashboardVersion {
  hash: string;
  updatedAt: number | null;
  /** The schema version the server stores, before the browser upgrades it on load. */
  storedVersion: number;
  snapshot: any;
}

const loadedDashboardVersions = new Map<string, LoadedDashboardVersion>();

// A dashboard object that lost a save conflict keeps saving against its own base hash, so a stale screen can never silently overwrite.
const staleDashboardHashes = new WeakMap<object, string>();

// A conflict closed without a choice keeps every later save on the old base hash, so it reopens the dialog instead of saving silently.
const unresolvedDashboardConflicts = new Map<string, LoadedDashboardVersion>();

const importMoment = async () => {
  if (!momentInitialized) {
    const momentModule: any = await import("moment");
    moment = momentModule.default;
    momentInitialized = true;
  }
  return moment;
};

export const modifySQLQuery = async (
  currentTimeObj: any,
  querySQL: String,
  timestampColumn: string,
) => {
  await importMoment();

  const startTime = moment(String(currentTimeObj.start_time)).format("YYYY-MM-DDThh:mm:ssZ");
  const endTime = moment(String(currentTimeObj.end_time)).format("YYYY-MM-DDThh:mm:ssZ");
  const replaceString = `time_range(${timestampColumn},'${startTime}', '${endTime}')`;
  let modString: String = "";

  if (querySQL.match(/time_range[^)]*\)/)) {
    modString = querySQL.replace(/time_range[^)]*\)/, replaceString);
  } else if (querySQL.match(/WHERE/)) {
    modString = querySQL.replace(/WHERE/, "WHERE " + replaceString + " and  ");
  } else {
    modString = querySQL;
  }

  moment = null;
  return modString;
};

// ----------- Methods to retrieve dashboard data
export function getConsumableDateTime(dateObj: any) {
  if (dateObj.tab == "relative") {
    // watcher issue based on changeRelativeDate() in logs/Index.vue
    if (typeof dateObj.relative.value == "string") {
      dateObj.relative.value = dateObj.relative.value.replace(/[^\d]/g, "");
    }

    let period = "";
    let periodValue = 0;
    // arithmetic on weeks is not supported; convert to days.

    if (dateObj.relative.period.label.toLowerCase() == "weeks") {
      period = "days";
      periodValue = dateObj.relative.value * 7;
    } else {
      period = dateObj.relative.period.label.toLowerCase();
      periodValue = dateObj.relative.value;
    }
    const subtractObject = '{"' + period + '":' + periodValue + "}";

    const endTimeStamp = new Date();
    // if (searchObj.data.resultGrid.currentPage > 0) {
    //   endTimeStamp = searchObj.data.resultGrid.currentDateTime;
    // } else {
    //   searchObj.data.resultGrid.currentDateTime = endTimeStamp;
    // }

    const startTimeStamp = subtractRelativeTime(endTimeStamp, JSON.parse(subtractObject));

    return {
      start_time: startTimeStamp,
      end_time: endTimeStamp,
    };
  } else {
    let start, end;
    if (dateObj.absolute.date.from == "" && dateObj.absolute.startTime == "") {
      start = new Date();
    } else {
      start = new Date(dateObj.absolute.date.from + " " + dateObj.absolute.startTime);
    }
    if (dateObj.absolute.date.to == "" && dateObj.absolute.endTime == "") {
      end = new Date();
    } else {
      end = new Date(dateObj.absolute.date.to + " " + dateObj.absolute.endTime);
    }
    const rVal = {
      start_time: start,
      end_time: end,
    };
    return rVal;
  }
}

//get all dashboards by folderId
//api call
//save to store
//get all dashboards by folderId
//api call
//save to store
const applyDashboards = (store: any, folderId: any, dashboards: any[]) => {
  const migratedDashboards = dashboards.map((dashboard: any) => ({
    dashboard: {
      version: dashboard.version,
      folderId: dashboard.folder_id,
      folderName: dashboard.folder_name,
      dashboardId: dashboard.dashboard_id,
      title: dashboard.title,
      description: dashboard.description,
      role: dashboard.role,
      owner: dashboard.owner,
      created: dashboard.created,
    },
    hash: dashboard.hash.toString(),
  }));

  const sorted = migratedDashboards
    .map((dashboard: any) => dashboard.dashboard)
    .sort((a: any, b: any) => b.created.localeCompare(a.created));

  // save to store
  store.dispatch("setAllDashboardList", {
    ...store.state.organizationData.allDashboardList,
    [folderId]: sorted,
  });

  // Returned as well as stored: Dashboards.vue assigns the result straight to
  // its table rows.
  return sorted;
};

export const getAllDashboards = async (store: any, folderId: any, force = false) => {
  //call only if we have folderId
  if (!folderId) return;
  const org = store.state.selectedOrganization.identifier;
  // Reads the query cache; `force` is for post-mutation reloads, which must
  // reach the server.
  const options = dashboardsByFolderQuery(org, folderId);
  if (force) {
    await queryClient.invalidateQueries({
      queryKey: options.queryKey,
      exact: true,
      refetchType: "none",
    });
  }
  const dashboards = await queryClient.fetchQuery(options);

  return applyDashboards(store, folderId, dashboards);
};

/**
 * Read a folder's dashboards into the page.
 *
 * Wraps the query's own `load` so the mapping and the Vuex bridge happen once,
 * here. The extra step over a plain `load` is the fallback: when the query
 * entry has been evicted but the store still holds the folder, that copy paints
 * rather than the table going empty while the request runs.
 */
export const loadDashboardsByFolderId = (
  store: any,
  folderId: any,
  opts: { apply: (rows: any[]) => void; loading?: Ref<boolean> },
) => {
  const org = store.state.selectedOrganization.identifier;
  const fallback =
    queryClient.getQueryData(dashboardKeys.byFolder(org, folderId)) === undefined
      ? store.state.organizationData.allDashboardList[String(folderId)]
      : undefined;
  if (fallback) {
    opts.apply(fallback);
    if (opts.loading) opts.loading.value = false;
  }

  return fetchInto(dashboardsByFolderQuery(org, folderId), {
    apply: (list: any[]) => opts.apply(applyDashboards(store, folderId, list)),
    ...(fallback ? {} : { loading: opts.loading }),
  });
};
export const getFoldersListByType = async (store: any, type: any) => {
  // Reads the query cache: within the tier's staleTime a remount is a cache hit
  // instead of a request, and concurrent callers share one in-flight fetch.
  const folders = await queryClient.fetchQuery(
    foldersQuery(store.state.selectedOrganization.identifier, type),
  );

  // Bridge for consumers still reading Vuex directly. Deleted with the last one.
  store.dispatch("setFoldersByType", { [type]: folders });

  return store.state.organizationData.foldersByType[type];
};

//get all dashboards by folderId if not there then call api else return from store
export const getAllDashboardsByFolderId = async (store: any, folderId: any) => {
  // No Vuex short-circuit: that made the store a second cache layer that never
  // revalidated, so a folder fetched once stayed frozen for the session. The
  // query's own staleTime governs instead.
  await getAllDashboards(store, folderId);
  return store.state.organizationData.allDashboardList[folderId];
};

export const getTabDataFromTabId = (dashboardData: any, tabId: any) => {
  // find tab from tabId
  return dashboardData?.tabs?.find((tab: any) => tab.tabId == tabId);
};

const getMaxIAndMaxYFromTab = (tab: any) => {
  let maxI = 0;
  let maxY = 0;
  let lastPanel = tab.panels[tab.panels.length - 1];
  tab.panels.map((it: any) => {
    maxI = Math.max(it.layout?.i || 0, maxI);
    maxY = Math.max(it.layout?.y || 0, maxY);
    // last panel will have max y
    if (maxY == it.layout?.y) {
      lastPanel = it;
    }
  });
  return { maxI, maxY, lastPanel };
};

interface ScopedVariable {
  name: string;
  type: string;
  scope?: string;
  tabs?: string[];
  panels?: string[];
  query_data: unknown;
}

interface MovedPanel {
  id: string;
  title?: string;
  queries?: unknown[];
  markdownContent?: string;
  htmlContent?: string;
  config?: { drilldown?: PanelDrilldown[]; no_data_text?: string };
}

interface PanelDrilldown {
  data?: {
    url?: string;
    logsQuery?: string;
    variables?: { name?: string; value?: string }[];
  };
}

const drilldownTemplates = (panel: MovedPanel) =>
  (panel.config?.drilldown ?? []).flatMap(({ data }) => [
    data?.url,
    data?.logsQuery,
    ...(data?.variables ?? []).flatMap((variable) => [variable.name, variable.value]),
  ]);

const listsAnyPanel = (variable: ScopedVariable, panelIds: Set<string>) =>
  variable.scope === "panels" && (variable.panels ?? []).some((id) => panelIds.has(id));

const variableNamesUsedByPanels = (
  variables: ScopedVariable[],
  panels: MovedPanel[],
  panelIds: Set<string>,
) => {
  // Ad hoc filters apply tab-wide by design, so they never follow a panel.
  const textCandidates = variables.filter((v) => v.type !== "dynamic_filters").map((v) => v.name);
  const graph = buildVariablesDependencyGraph(variables);
  const pending: string[] = panels.flatMap((panel) => [
    ...(getVariablesReferencedInQueries(variables, panel.queries) ?? []).map((v) => v.name),
    ...getReferencedVariableNames(
      [
        panel.title,
        panel.markdownContent,
        panel.htmlContent,
        panel.config?.no_data_text,
        ...drilldownTemplates(panel),
      ],
      textCandidates,
    ),
  ]);
  // A variable scoped to a moved panel follows it even when unreferenced, so its parents must follow too.
  pending.push(...variables.filter((v) => listsAnyPanel(v, panelIds)).map((v) => v.name));
  const used = new Set<string>();
  while (pending.length > 0) {
    const name = pending.pop()!;
    if (used.has(name)) continue;
    used.add(name);
    pending.push(...(graph[name]?.parentVariables ?? []));
  }
  return used;
};

// A scoped variable resolves only in its listed tabs, so panels leaving a tab take the ones they use (and their parents) along.
const extendScopedVariablesToTab = (
  variables: ScopedVariable[],
  panels: MovedPanel[],
  fromTabId: string,
  toTabId: string,
) => {
  const movedIds = new Set(panels.map((panel) => panel.id));
  const used = variableNamesUsedByPanels(variables, panels, movedIds);
  variables.forEach((variable) => {
    if (!variable.tabs || variable.tabs.includes(toTabId)) return;
    const followsTab =
      variable.scope === "tabs" && used.has(variable.name) && variable.tabs.includes(fromTabId);
    // The variable editor drops a listed panel whose tab is not among the variable's tabs.
    if (followsTab || listsAnyPanel(variable, movedIds)) variable.tabs.push(toTabId);
  });
};

export const addPanel = async (
  store: any,
  dashboardId: any,
  panelData: any,
  folderId: any,
  tabId: any,
  variablesToUpdate?: { variableNames: string[]; newPanelId: string; sourcePanelId?: string },
  newVariables?: any[],
) => {
  // get the object of panel data
  // find the dashboard and add the panel data to dashboard object
  // call the update dashboard function

  const currentDashboard = await getDashboard(store, dashboardId, folderId);

  // The tab may have been discarded by a conflict reload or deleted by a teammate.
  const tab = getTabDataFromTabId(currentDashboard, tabId);
  if (!tab) throw new Error(gt("dashboard.panelDraft.tabMissingOnSave"));

  // Add new variables first (from Add Panel session)
  if (newVariables && newVariables.length > 0) {
    if (!currentDashboard.variables) {
      currentDashboard.variables = { list: [] };
    }
    if (!currentDashboard.variables.list) {
      currentDashboard.variables.list = [];
    }

    newVariables.forEach((v: any) => {
      // Check for duplicates
      const index = currentDashboard.variables.list.findIndex(
        (existing: any) => existing.name === v.name,
      );
      if (index === -1) {
        currentDashboard.variables.list.push(v);
      } else {
        // If it exists, overwrite it (in case it was updated)
        currentDashboard.variables.list[index] = v;
      }
    });
  }

  // Update variables if needed (for variables created from Add Panel that use "current_panel")
  if (variablesToUpdate) {
    const { variableNames, newPanelId, sourcePanelId } = variablesToUpdate;
    currentDashboard.variables?.list?.forEach((variable: any) => {
      if (variableNames.includes(variable.name)) {
        // Check if variable has "current_panel" in panels array
        if (variable.panels?.includes("current_panel")) {
          // Replace "current_panel" with the actual panel ID
          variable.panels = variable.panels.map((id: string) =>
            id === "current_panel" ? newPanelId : id,
          );
        }
      }
      // A copy keeps working only if it is listed alongside its source in panel-scoped variables.
      if (
        sourcePanelId &&
        variable.scope === "panels" &&
        variable.panels?.includes(sourcePanelId) &&
        !variable.panels.includes(newPanelId)
      ) {
        variable.panels.push(newPanelId);
      }
    });
  }

  if (!tab.panels) {
    tab.panels = [];
  }

  // A save that lost a conflict left this panel in the working copy; saving it again replaces it instead of adding a twin.
  const existingIndex = tab.panels.findIndex((panel: any) => panel.id === panelData.id);
  if (existingIndex !== -1) {
    panelData.layout = tab.panels[existingIndex].layout;
    tab.panels[existingIndex] = panelData;
    return await updateDashboard(
      store,
      store.state.selectedOrganization.identifier,
      dashboardId,
      currentDashboard,
      folderId ?? "default",
    );
  }

  const { maxI, maxY, lastPanel } = getMaxIAndMaxYFromTab(tab);

  const newLayoutObj = {
    x: 0,
    y: tab.panels?.length > 0 ? maxY + 20 : 0,
    w: 96,
    h: 18,
    i: maxI + 1,
    panelId: panelData.id,
    static: false,
  };

  // check if last panel has enthough space to add new panel
  if (tab.panels.length > 0) {
    //check if new panel can be added
    if (192 - (lastPanel.layout.x + lastPanel.layout.w) >= newLayoutObj.w) {
      newLayoutObj.y = lastPanel.layout.y;
      newLayoutObj.x = lastPanel.layout.x + lastPanel.layout.w;
    }
  }

  // if (!currentDashboard.layouts) {
  //   currentDashboard.layouts = [];
  // }
  // currentDashboard.layouts.push(newLayoutObj);

  //set layout of new panel
  panelData.layout = newLayoutObj;
  tab.panels.push(panelData);

  return await updateDashboard(
    store,
    store.state.selectedOrganization.identifier,
    dashboardId,
    currentDashboard,
    folderId ?? "default",
  );
};

export const addVariable = async (
  t: TranslateFn,
  store: any,
  dashboardId: any,
  variableData: any,
  folderId: any,
) => {
  const currentDashboard: any = await getDashboard(store, dashboardId, folderId);
  if (!currentDashboard.variables) {
    currentDashboard.variables = {};
    currentDashboard.variables.showDynamicFilters = false;
    currentDashboard.variables.list = [];
  }

  const variableExists = currentDashboard.variables.list.filter(
    (it: any) => it.name == variableData.name,
  );

  if (variableExists.length) {
    throw new Error(t("dashboard.variableNameAlreadyExists"));
  }

  currentDashboard.variables.list.push(variableData);

  return await updateDashboard(
    store,
    store.state.selectedOrganization.identifier,
    dashboardId,
    currentDashboard,
    folderId ?? "default",
  );
};

export const deleteVariable = async (
  store: any,
  dashboardId: any,
  variableName: any,
  folderId: any,
) => {
  // get the object of panel id
  // find the dashboard and remove the panel data to dashboard object
  // call the update dashboard function
  const currentDashboard = await getDashboard(store, dashboardId, folderId);

  //remove panel from current dashboard
  const variableIndex = currentDashboard.variables.list.findIndex(
    (variable: any) => variable.name == variableName,
  );
  if (variableIndex === -1) return;
  currentDashboard.variables.list.splice(variableIndex, 1);

  return await updateDashboard(
    store,
    store.state.selectedOrganization.identifier,
    dashboardId,
    currentDashboard,
    folderId ?? "default",
  );
};

export const deletePanel = async (
  store: any,
  dashboardId: any,
  panelId: any,
  folderId: any,
  tabId: any,
) => {
  // get the object of panel id
  // find the dashboard and remove the panel data to dashboard object
  // call the update dashboard function
  const currentDashboard = await getDashboard(store, dashboardId, folderId);

  // find tab from tabId
  const tab = getTabDataFromTabId(currentDashboard, tabId);

  //remove panel from current dashboard
  const panelIndex = tab?.panels?.findIndex((panel: any) => panel.id == panelId) ?? -1;
  // The panel may already be gone from this copy; splice(-1, 1) would drop the last panel instead.
  if (panelIndex === -1) return;
  tab.panels.splice(panelIndex, 1);
  // currentDashboard.panels = currentDashboard.panels;

  //remove layout from current dashboard
  // const layoutIndex = currentDashboard.layouts.findIndex(
  //   (layout: any) => layout.panelId == panelId
  // );
  // currentDashboard.layouts.splice(layoutIndex, 1);
  // currentDashboard.layouts = currentDashboard.layouts;

  await updateDashboard(
    store,
    store.state.selectedOrganization.identifier,
    dashboardId,
    currentDashboard,
    folderId,
  );

  // The panel is gone, so its cached results are unreachable — without this they
  // sit in IndexedDB until the 24 h TTL or the record cap reclaims them.
  await dropPanelCache(store.state.selectedOrganization.identifier, folderId, dashboardId, panelId);
  deletePanelDraftsFor({
    org: store.state.selectedOrganization.identifier,
    dashboardId: String(dashboardId),
    panelId: String(panelId),
  });
};

export const updateVariable = async (
  t: TranslateFn,
  store: any,
  dashboardId: any,
  variableName: any,
  variableData: any,
  folderId?: any,
) => {
  // get the object of panel id
  // find the dashboard and remove the panel data to dashboard object
  // call the update dashboard function
  // Get the current dashboard from the store
  const currentDashboard = await getDashboard(store, dashboardId, folderId);
  // Find the index of the variable in the list
  const variableIndex = currentDashboard.variables.list.findIndex(
    (variable: any) => variable.name == variableName,
  );
  if (variableIndex === -1) return;
  //if name already exists
  const variableExists = currentDashboard.variables.list.filter(
    (it: any) => it.name == variableData.name,
  );

  if (variableName != variableData.name && variableExists.length) {
    throw new Error(t("dashboard.variableNameAlreadyExists"));
  }

  // Update the variable data in the list
  currentDashboard.variables.list[variableIndex] = variableData;
  // Update the dashboard in the store
  await updateDashboard(
    store,
    store.state.selectedOrganization.identifier,
    dashboardId,
    currentDashboard,
    folderId,
  );
};

export const updatePanel = async (
  store: any,
  dashboardId: any,
  panelData: any,
  folderId: any,
  tabId: any,
) => {
  // get the object of panel id
  // find the dashboard and remove the panel data to dashboard object
  // call the update dashboard function
  const currentDashboard = await getDashboard(store, dashboardId, folderId);

  // A teammate may have moved the panel to another tab since the editor opened.
  const found = findPanelById(currentDashboard, panelData.id, tabId);
  if (!found) throw new Error(gt("dashboard.panelDraft.panelMissingOnSave"));
  found.tab.panels[found.index] = panelData;
  return await updateDashboard(
    store,
    store.state.selectedOrganization.identifier,
    dashboardId,
    currentDashboard,
    folderId,
  );
};

const clearUnresolvedDashboardConflict = (dashboardId: any) => {
  unresolvedDashboardConflicts.delete(String(dashboardId));
  if (dashboardSaveConflictState.unresolvedDashboardId === String(dashboardId))
    dashboardSaveConflictState.unresolvedDashboardId = "";
};

// The dashboard model serialises camelCase; snake_case is kept for older servers.
const updatedAtOf = (data: any): number | null =>
  Number(data?.updatedAt ?? data?.updated_at) || null;

// An inherited key such as `constructor` must never resolve to a shared prototype object.
const ownDashboard = (store: any, dashboardId: any) => {
  if (dashboardId === "__proto__" || dashboardId === "constructor" || dashboardId === "prototype")
    return undefined;
  const all = store.state.organizationData.allDashboardData;
  return Object.prototype.hasOwnProperty.call(all, dashboardId) ? all[dashboardId] : undefined;
};

const retrieveAndStoreDashboardData = async (
  store: any,
  dashboardId: any,
  folderId: any,
  apiResponse: any,
) => {
  const version = apiResponse.data.version;
  const dashboardKey = `v${version}`;
  const dashboardData = apiResponse.data[dashboardKey];
  const hash = apiResponse.data.hash.toString();

  const convertedData = convertDashboardSchemaVersion(dashboardData);

  loadedDashboardVersions.clear();
  loadedDashboardVersions.set(String(dashboardId), {
    hash,
    updatedAt: updatedAtOf(apiResponse.data),
    storedVersion: version,
    snapshot: structuredClone(toRaw(convertedData ?? null)),
  });

  store.dispatch("setAllDashboardListHash", {
    [dashboardId]: hash,
  });

  store.dispatch("setDashboardData", {
    [dashboardId]: convertedData,
    hash: hash,
  });

  return ownDashboard(store, dashboardId);
};

const putDashboard = async (
  store: any,
  org: any,
  dashboardId: any,
  currentDashboardData: any,
  folderId: any,
  hash?: string,
) => {
  // Every panel deletion path ends here, so a deleted panel never lingers in an annotation source.
  pruneAnnotationSourcePanels(currentDashboardData);
  const isObject = !!currentDashboardData && typeof currentDashboardData === "object";
  // The server only stamps updatedAt on create and stores the client's value on update, so the save carries its own time.
  const body = isObject
    ? { ...toRaw(currentDashboardData), updatedAt: Date.now() * 1000 }
    : currentDashboardData;
  const res = await dashboardService.save(
    org,
    dashboardId,
    body,
    folderId,
    hash ??
      (isObject ? staleDashboardHashes.get(toRaw(currentDashboardData)) : undefined) ??
      unresolvedDashboardConflicts.get(String(dashboardId))?.hash ??
      store.state.organizationData.allDashboardListHash[dashboardId],
  );
  if (isObject) staleDashboardHashes.delete(toRaw(currentDashboardData));
  clearUnresolvedDashboardConflict(dashboardId);
  return res;
};

const reloadSavedDashboard = async (
  store: any,
  dashboardId: any,
  folderId: any,
  onlyIfStillCached = false,
) => {
  const apiResponse = await dashboardService.get_Dashboard(
    store.state.selectedOrganization.identifier,
    dashboardId,
    folderId,
  );

  // The store caches one dashboard, so storing this one would evict one opened during the save.
  if (!onlyIfStillCached || ownDashboard(store, dashboardId))
    await retrieveAndStoreDashboardData(store, dashboardId, folderId, apiResponse);
  await getAllDashboards(store, folderId, true);
};

export const updateDashboard = async (
  store: any,
  org: any,
  dashboardId: any,
  currentDashboardData: any,
  folderId: any,
  hash?: string,
) => {
  const res = await putDashboard(store, org, dashboardId, currentDashboardData, folderId, hash);
  await reloadSavedDashboard(store, dashboardId, folderId);
  return res;
};

/** The server version the cached dashboard was last loaded from, captured before any in-place edit. */
export const getLoadedDashboardVersion = (dashboardId: any): LoadedDashboardVersion | null =>
  loadedDashboardVersions.get(String(dashboardId)) ?? null;

/** True when the server still stores the loaded dashboard at an older schema than the one it is shown in. */
export const isDashboardStoredAtOldVersion = (dashboardId: any): boolean =>
  (getLoadedDashboardVersion(dashboardId)?.storedVersion ?? CURRENT_DASHBOARD_SCHEMA_VERSION) <
  CURRENT_DASHBOARD_SCHEMA_VERSION;

/** Whether the working copy differs from the loaded version, beyond key order and the defaults getDashboard fills in. */
export const hasUnsavedDashboardEdits = (dashboardId: any, workingCopy: any): boolean => {
  const loaded = getLoadedDashboardVersion(dashboardId)?.snapshot;
  if (!loaded) return false;
  const base = structuredClone(loaded);
  ensureVariablesStructure(base);
  return !same(base, toRaw(workingCopy));
};

/** This object keeps saving with its old hash, so it conflicts again instead of overwriting. */
export const markDashboardStale = (dashboardData: any, hash: string | undefined) => {
  if (!dashboardData || typeof dashboardData !== "object" || !hash) return;
  staleDashboardHashes.set(toRaw(dashboardData), hash);
};

export const getUnresolvedDashboardConflict = (dashboardId: any) =>
  unresolvedDashboardConflicts.get(String(dashboardId)) ?? null;

/** Records the base an unresolved conflict saves against; null clears it. */
export const setUnresolvedDashboardConflict = (
  dashboardId: any,
  base: LoadedDashboardVersion | null,
) => {
  if (base) unresolvedDashboardConflicts.set(String(dashboardId), base);
  else clearUnresolvedDashboardConflict(dashboardId);
};

/** Reads the server's current version without touching the cache, which stays the user's working copy. */
export const fetchServerDashboard = async (store: any, dashboardId: any, folderId: any) => {
  const apiResponse = await dashboardService.get_Dashboard(
    store.state.selectedOrganization.identifier,
    dashboardId,
    folderId,
  );
  const version = apiResponse.data.version;
  return {
    data: convertDashboardSchemaVersion(apiResponse.data[`v${version}`]),
    hash: apiResponse.data.hash.toString() as string,
    updatedAt: updatedAtOf(apiResponse.data),
    storedVersion: version as number,
  };
};

/** Makes the cached dashboard equal to `source` in place, so views holding the cached object show it too. */
export const adoptDashboardWorkingCopy = (store: any, dashboardId: any, source: any) => {
  const target = ownDashboard(store, dashboardId);
  if (!target || !source || toRaw(target) === toRaw(source)) return;
  const next = JSON.parse(JSON.stringify(toRaw(source)));
  // The source can be JSON-editor input, so keys that reach Object.prototype are never copied or deleted.
  for (const key of Object.keys(target)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (!Object.prototype.hasOwnProperty.call(next, key)) delete target[key];
  }
  for (const key of Object.keys(next)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    target[key] = next[key];
  }
};

/** Re-fetches a dashboard into the store, replacing the cached copy and its hash. */
export const fetchLatestDashboard = async (store: any, dashboardId: any, folderId: any) => {
  const apiResponse = await dashboardService.get_Dashboard(
    store.state.selectedOrganization.identifier,
    dashboardId,
    folderId,
  );
  const data = await retrieveAndStoreDashboardData(store, dashboardId, folderId, apiResponse);
  return {
    data,
    hash: apiResponse.data.hash.toString() as string,
    updatedAt: updatedAtOf(apiResponse.data),
  };
};

// Helper function to ensure variables structure exists with proper defaults
const ensureVariablesStructure = (dashboard: any): void => {
  if (!dashboard.variables) {
    dashboard.variables = {
      showDynamicFilters: false,
      list: [],
    };
  } else {
    // Ensure showDynamicFilters has a default value
    if (dashboard.variables.showDynamicFilters === undefined) {
      dashboard.variables.showDynamicFilters = false;
    }
    // Ensure list is an array
    if (!Array.isArray(dashboard.variables.list)) {
      dashboard.variables.list = [];
    }
  }
};

// Bounds the parallel folder listings while the lookup can still stop at the first match.
const FOLDER_LOOKUP_BATCH = 6;

/** The folder a dashboard lives in, for links that name only the dashboard; null when it cannot be found. */
export const findDashboardFolderId = async (
  org: string,
  dashboardId: string,
): Promise<string | null> => {
  // A folder the user cannot list is skipped here, not reported as an access refusal.
  const quiet = { silentForbidden: true };
  // Two small requests find most dashboards, so the folder-by-folder scan is only the fallback.
  const byTitle = async (): Promise<string | null> => {
    const response = await dashboardService.get_Dashboard(org, dashboardId, undefined, quiet);
    const body = response?.data?.[`v${response?.data?.version}`];
    const title = typeof body?.title === "string" ? body.title : "";
    if (!title) return null;
    const res = await dashboardService.list(0, 1000, "name", false, "", org, "", title, quiet);
    const hit = (res?.data?.dashboards ?? [])
      .map(toSearchHit)
      .find((row: DashboardSearchHit) => row.dashboardId === dashboardId);
    return hit?.folderId ?? null;
  };
  const quick = await byTitle().catch(() => null);
  if (quick) return quick;
  // Uncached, so a moved dashboard is not sent to the folder it left.
  const folders: Folder[] =
    (await commonService.list_Folders(org, "dashboards", quiet)).data?.list ?? [];
  // Each folder is listed under its own permission, so a user barred from "default" still finds it.
  const holds = async (folderId: string): Promise<boolean> => {
    const res = await dashboardService
      .list(0, 1000, "name", false, "", org, folderId, "", quiet)
      .catch(() => null);
    return (res?.data?.dashboards ?? []).some(
      (row: unknown) => toSearchHit(row).dashboardId === dashboardId,
    );
  };
  for (let i = 0; i < folders.length; i += FOLDER_LOOKUP_BATCH) {
    const batch = folders.slice(i, i + FOLDER_LOOKUP_BATCH);
    const found = await Promise.all(batch.map((folder) => holds(folder.folderId)));
    const index = found.indexOf(true);
    if (index !== -1) return batch[index].folderId;
  }
  return null;
};

export const getDashboard = async (store: any, dashboardId: any, folderId: any) => {
  // The id comes from the URL, and a prototype key would hand back Object.prototype to be mutated.
  if (dashboardId === "__proto__" || dashboardId === "constructor" || dashboardId === "prototype")
    return {};

  // check if dashboard data is present in store
  let dashboardJson = ownDashboard(store, dashboardId);

  if (!dashboardJson && dashboardId) {
    clearUnresolvedDashboardConflict(dashboardId);
    const apiResponse = await dashboardService.get_Dashboard(
      store.state.selectedOrganization.identifier,
      dashboardId,
      folderId,
    );

    dashboardJson = await retrieveAndStoreDashboardData(store, dashboardId, folderId, apiResponse);
  }

  if (!dashboardJson) {
    return {};
  }

  // Ensure variables structure always exists (fix for dashboards with no variables)
  ensureVariablesStructure(dashboardJson);

  // Fix duplicate panel IDs and layout IDs (layout.i) and check if any were found
  const hasDuplicateIds = dedupeDashboardIds(dashboardJson);

  // The reserved timestamp column is not allowed as a SQL output alias —
  // normalize it to `ts`. Returns true when anything was rewritten, so we
  // persist it (save + re-fetch) exactly like duplicate panel IDs.
  const timestampColumn = store.state.zoConfig?.timestamp_column ?? "_timestamp";
  const hasReservedAlias = normalizeReservedTimestampAlias(dashboardJson, timestampColumn);

  // If any fix changed the dashboard, save it and retrieve the updated version
  if (hasDuplicateIds || hasReservedAlias) {
    // Save the dashboard with the applied fixes
    await updateDashboard(
      store,
      store.state.selectedOrganization.identifier,
      dashboardId,
      dashboardJson,
      folderId ?? "default",
    );

    // Retrieve the dashboard again to get the updated version with new IDs
    const apiResponse = await dashboardService.get_Dashboard(
      store.state.selectedOrganization.identifier,
      dashboardId,
      folderId,
    );

    dashboardJson = await retrieveAndStoreDashboardData(store, dashboardId, folderId, apiResponse);

    // Ensure variables structure exists after re-fetching too
    ensureVariablesStructure(dashboardJson);
  }

  return dashboardJson;
};

// Fix duplicate panel.id values by assigning unique ones
const PANEL_ID_PREFIX = "Panel_ID";

const fixDuplicatePanelIds = (dashboardJson: any): boolean => {
  const panelIdSet = new Set<string>();
  let hasDuplicates = false;

  for (const tab of dashboardJson?.tabs || []) {
    if (!Array.isArray(tab?.panels)) continue;

    for (const panel of tab.panels) {
      const originalId = panel?.id;
      if (!originalId) continue;

      if (panelIdSet.has(originalId)) {
        const newId = generateUniquePanelId(panelIdSet);
        panel.id = newId;
        hasDuplicates = true;
      }

      panelIdSet.add(panel.id);
    }
  }

  return hasDuplicates;
};

const generateUniquePanelId = (existingIds: Set<string>): string => {
  let id;
  do {
    id = `${PANEL_ID_PREFIX}${Math.floor(1000000 + Math.random() * 9000000)}`;
  } while (existingIds.has(id));
  return id;
};

/**
 * Drop deleted ids from the *query* cache entry for a folder.
 *
 * The Vuex copy is a bridge; the list paints from the query cache, and a cached
 * paint happens before any refetch. Pruning only Vuex left the deleted rows to
 * flash back on the next visit — and inside the tier's staleTime the refetch
 * that would have corrected them never went out at all.
 *
 * The cached entry holds the raw API shape, so ids are `dashboard_id`.
 */
const pruneDashboardQueryCache = (store: any, folderId: string, ids: string[]) => {
  const org = store.state.selectedOrganization?.identifier;
  if (!org) return;
  const cached = queryClient.getQueryData(dashboardKeys.byFolder(org, folderId));
  if (!Array.isArray(cached)) return;
  const remaining = cached.filter((d: any) => !ids.includes(d.dashboard_id ?? d.dashboardId));
  if (remaining.length !== cached.length) {
    queryClient.setQueryData(dashboardKeys.byFolder(org, folderId), remaining);
  }
};

// A deleted dashboard deletes or changes the reports that include it.
const invalidateReportsOfDeletedDashboards = (store: {
  state: { selectedOrganization?: { identifier?: string } };
}) => {
  const org = store.state.selectedOrganization?.identifier;
  if (org) void queryClient.invalidateQueries({ queryKey: reportKeys.all(org) });
};

// Fix duplicate panel layout ids (layout.i). layout.i is a numeric grid-slot
// id scoped to a tab, so dedupe per-tab and continue from the tab's max i.
const fixDuplicateLayoutIds = (dashboardJson: any): boolean => {
  let hasDuplicates = false;

  for (const tab of dashboardJson?.tabs || []) {
    if (!Array.isArray(tab?.panels)) continue;

    const usedIds = new Set<number>();
    let maxI = 0;
    for (const panel of tab.panels) {
      if (typeof panel?.layout?.i === "number") {
        maxI = Math.max(maxI, panel.layout.i);
      }
    }

    for (const panel of tab.panels) {
      if (!panel?.layout) continue;

      const currentId = panel.layout.i;
      if (typeof currentId !== "number" || usedIds.has(currentId)) {
        panel.layout.i = ++maxI;
        hasDuplicates = true;
      }

      usedIds.add(panel.layout.i);
    }
  }

  return hasDuplicates;
};

// Dedupe both panel ids and layout ids in place. Used on dashboard load and at
// import time (post schema migration). Returns true if anything was changed.
export const dedupeDashboardIds = (dashboardJson: any): boolean => {
  const fixedPanelIds = fixDuplicatePanelIds(dashboardJson);
  const fixedLayoutIds = fixDuplicateLayoutIds(dashboardJson);
  return fixedPanelIds || fixedLayoutIds;
};

export const deleteDashboardById = async (store: any, dashboardId: any, folderId: any) => {
  // Delete the dashboard using the dashboardService
  await dashboardService.delete(store.state.selectedOrganization.identifier, dashboardId, folderId);

  // Get list of all dashboard of all folders
  const allDashboardList = store.state.organizationData.allDashboardList;

  if (allDashboardList[folderId]) {
    // Filter out the deleted dashboard from the list
    const newDashboards = allDashboardList[folderId].filter(
      (dashboard: any) => dashboard.dashboardId !== dashboardId,
    );

    // Update the allDashboardList in the store with the new list
    store.dispatch("setAllDashboardList", {
      ...allDashboardList,
      [folderId]: newDashboards,
    });
  }

  pruneDashboardQueryCache(store, folderId, [dashboardId]);
  invalidateReportsOfDeletedDashboards(store);

  await dropDashboardPanelCache(store.state.selectedOrganization.identifier, folderId, dashboardId);
  deletePanelDraftsFor({
    org: store.state.selectedOrganization.identifier,
    dashboardId: String(dashboardId),
  });
  deleteEditorDraftsFor({
    kind: "dashboard_settings",
    org: store.state.selectedOrganization.identifier,
    entityId: String(dashboardId),
  });

  const allDashboardData = store.state.organizationData.allDashboardData;

  if (allDashboardData[dashboardId]) {
    const newDashboardData = { ...allDashboardData };
    delete newDashboardData[dashboardId];

    store.dispatch("setDashboardData", newDashboardData);

    // remove current dashboard hash from allDashboardListHash
    delete store.state.organizationData.allDashboardListHash[dashboardId];

    // update the allDashboardList in the store
    store.dispatch("setAllDashboardListHash", {
      ...store.state.organizationData.allDashboardListHash,
    });
  }
};

/**
 * Evict already-deleted dashboards from the cached per-folder lists.
 *
 * `deleteDashboardById` does this for the single-delete path. Bulk delete goes
 * straight to the service, so without this the source folder keeps serving a
 * stale list from cache (folder navigation is cache-first via
 * `getAllDashboardsByFolderId`) and the deleted rows reappear until a manual
 * refresh.
 *
 * @param idsByFolder folder id → dashboard ids deleted from that folder
 */
export const evictDashboardsFromCache = (store: any, idsByFolder: Map<string, string[]>) => {
  const allDashboardList = store.state.organizationData?.allDashboardList ?? {};
  const next = { ...allDashboardList };
  let changed = false;
  invalidateReportsOfDeletedDashboards(store);

  idsByFolder.forEach((ids, folderId) => {
    pruneDashboardQueryCache(store, folderId, ids);
    for (const id of ids) {
      void dropDashboardPanelCache(store.state.selectedOrganization.identifier, folderId, id);
      deletePanelDraftsFor({ org: store.state.selectedOrganization.identifier, dashboardId: id });
      deleteEditorDraftsFor({
        kind: "dashboard_settings",
        org: store.state.selectedOrganization.identifier,
        entityId: id,
      });
    }

    const cached = next[folderId];
    if (!Array.isArray(cached)) return; // folder never fetched — nothing stale
    const remaining = cached.filter((dashboard: any) => !ids.includes(dashboard.dashboardId));
    if (remaining.length !== cached.length) {
      next[folderId] = remaining;
      changed = true;
    }
  });

  if (changed) store.dispatch("setAllDashboardList", next);
};

export const getPanel = async (
  store: any,
  dashboardId: any,
  panelId: any,
  folderId: any,
  tabId: any,
) => {
  const currentDashboard = await getDashboard(store, dashboardId, folderId);

  return findPanelById(currentDashboard, panelId, tabId)?.panel;
};

export const getPanelId = () => {
  return "Panel_ID" + Math.floor(Math.random() * (99999 - 10 + 1)) + 10;
};

export const getTabId = () => {
  return (Math.floor(Math.random() * (99999 - 10 + 1)) + 10).toString();
};

// delete tabs
// have two option to delete tab
// 1. delete the tab with moving panels to other tab
// 2. delete the tab without moving panels to other tab

// it will take one arg called moveToTabName
// if moveToTabName is not provided, it will delete the tab without moving panels
// if moveToTabName is provided, it will delete the tab and move panels to other tab
export const deleteTab = async (
  store: any,
  dashboardId: any,
  folderId: any,
  deleteTabId: any,
  moveToTabId?: any,
) => {
  const currentDashboard = await getDashboard(store, dashboardId, folderId);
  const deleteTabData = getTabDataFromTabId(currentDashboard, deleteTabId);
  if (!deleteTabData) return;

  if (moveToTabId) {
    // move panels to other tab
    const moveToTabData = getTabDataFromTabId(currentDashboard, moveToTabId);
    if (!moveToTabData) return;
    if (!moveToTabData.panels) moveToTabData.panels = [];

    let { maxI, maxY } = getMaxIAndMaxYFromTab(moveToTabData);

    // for each panel, need to recalculate layout object
    (deleteTabData.panels ?? []).forEach((panel: any) => {
      maxY += 20;
      panel.layout.i = ++maxI;
      panel.layout.y = maxY;
    });

    moveToTabData.panels.push(...(deleteTabData.panels ?? []));
    extendScopedVariablesToTab(
      currentDashboard.variables?.list ?? [],
      deleteTabData.panels ?? [],
      deleteTabId,
      moveToTabId,
    );
  }
  // delete the tab
  currentDashboard.tabs = currentDashboard.tabs.filter((tab: any) => tab.tabId != deleteTabId);
  currentDashboard.variables?.list?.forEach((variable: ScopedVariable) => {
    const remaining = variable.tabs?.filter((id) => id !== deleteTabId);
    // An empty list reads as Global in the variable editor, so the last tab id stays.
    if (remaining?.length) variable.tabs = remaining;
  });

  const result = await updateDashboard(
    store,
    store.state.selectedOrganization.identifier,
    dashboardId,
    currentDashboard,
    folderId ?? "default",
  );
  // Moved panels live on in the other tab, so only panels deleted with the tab lose their drafts.
  if (!moveToTabId) {
    (deleteTabData.panels ?? []).forEach((panel: any) =>
      deletePanelDraftsFor({
        org: store.state.selectedOrganization.identifier,
        dashboardId: String(dashboardId),
        panelId: String(panel.id),
      }),
    );
  }
  return result;
};

export const editTab = async (
  store: any,
  dashboardId: any,
  folderId: any,
  tabId: any,
  tabData: any,
) => {
  const currentDashboardData = await getDashboard(store, dashboardId, folderId);
  const tab = getTabDataFromTabId(currentDashboardData, tabId);
  if (!tab) return;

  // only name will change
  tab.name = tabData.name;

  await updateDashboard(
    store,
    store.state.selectedOrganization.identifier,
    dashboardId,
    currentDashboardData,
    folderId ?? "default",
  );

  // return updated tab
  return tab;
};

/** Rejects only when the save itself is refused; that puts the old title back, except on a 409. */
export const renameDashboard = async (
  store: any,
  dashboardId: any,
  folderId: any,
  title: string,
) => {
  const folder = folderId ?? "default";
  const org = store.state.selectedOrganization.identifier;
  const warnReread = (error: any) =>
    console.warn("Dashboard renamed, but re-reading it failed:", error);

  // A dashboard no longer cached (another one opened since) is renamed on the server copy, leaving the cache alone.
  if (!ownDashboard(store, dashboardId)) {
    const latest = await fetchServerDashboard(store, dashboardId, folder);
    await putDashboard(store, org, dashboardId, { ...latest.data, title }, folder, latest.hash);
    await getAllDashboards(store, folder, true).catch(warnReread);
    return;
  }

  const currentDashboardData = await getDashboard(store, dashboardId, folderId);
  const previousTitle = currentDashboardData.title;
  currentDashboardData.title = title;

  try {
    await putDashboard(store, org, dashboardId, currentDashboardData, folder);
  } catch (error: any) {
    // A conflict keeps the new title: the cached copy is the working copy the conflict dialog saves.
    if (error?.response?.status !== 409) currentDashboardData.title = previousTitle;
    throw error;
  }
  // The server already holds the new title, so a failed re-read leaves a stale cache, not a failed rename.
  await reloadSavedDashboard(store, dashboardId, folder, true).catch(warnReread);
};

export const addTab = async (store: any, dashboardId: any, folderId: any, newTabData: any) => {
  // generate tab id
  newTabData.tabId = getTabId();

  const currentDashboardData = await getDashboard(store, dashboardId, folderId);

  currentDashboardData.tabs.push(newTabData);

  await updateDashboard(
    store,
    store.state.selectedOrganization.identifier,
    dashboardId,
    currentDashboardData,
    folderId ?? "default",
  );

  // return new tab data with new tab id
  return newTabData;
};

// move panel to another tab
export const movePanelToAnotherTab = async (
  store: any,
  dashboardId: any,
  panelId: any,
  folderId: any,
  currentTabId: any,
  moveToTabId?: any,
) => {
  const currentDashboard = await getDashboard(store, dashboardId, folderId);

  const currentTabData = getTabDataFromTabId(currentDashboard, currentTabId);
  const moveToTabData = getTabDataFromTabId(currentDashboard, moveToTabId);

  // panel data
  const panelData = currentTabData?.panels?.find((it: any) => it.id == panelId);
  if (!moveToTabData || !panelData) return;

  // delete panel in currentTab
  currentTabData.panels = currentTabData.panels.filter((panel: any) => panel.id != panelId);

  // Now, add panel to moveToTab
  if (!moveToTabData.panels) {
    moveToTabData.panels = [];
  }

  // need to change layout object
  const { maxI, maxY } = getMaxIAndMaxYFromTab(moveToTabData);

  //set layout of new panel
  panelData.layout.i = maxI + 1;
  panelData.layout.y = maxY + 20;
  moveToTabData.panels.push(panelData);
  extendScopedVariablesToTab(
    currentDashboard.variables?.list ?? [],
    [panelData],
    currentTabId,
    moveToTabId,
  );

  return await updateDashboard(
    store,
    store.state.selectedOrganization.identifier,
    dashboardId,
    currentDashboard,
    folderId ?? "default",
  );
};

/**
 * Legacy `organizationData.folders` list. Same endpoint and same ordering as
 * `getFoldersListByType(store, "dashboards")`, so it shares that query key —
 * loading the dashboards page no longer issues the request twice.
 */
export const getFoldersList = async (store: any) => {
  const folders = await queryClient.fetchQuery(
    foldersQuery(store.state.selectedOrganization.identifier, "dashboards"),
  );

  store.dispatch("setFolders", folders);

  return store.state.organizationData.folders;
};

export const deleteFolderById = async (store: any, folderId: any) => {
  await dashboardService.delete_Folder(store.state.selectedOrganization.identifier, folderId);
  // `getFoldersList` alone reads the cache back, so the deleted folder returns; the five sibling folder writes all go through this.
  await refreshFolderLists(store, "dashboards");
};

const refreshFolderLists = async (store: any, type: any) => {
  const scope = folderKeys.all(store.state.selectedOrganization.identifier);
  // The list just changed on the server, so invalidate first —
  // `getFoldersListByType` reads the query cache and would otherwise return the
  // still-fresh pre-mutation entry.
  await queryClient.invalidateQueries({ queryKey: scope });
  return Promise.all([
    getFoldersListByType(store, type),
    ...(type === "dashboards" ? [getFoldersList(store)] : []),
  ]);
};

export const deleteFolderByIdByType = async (store: any, folderId: any, type: any) => {
  await commonService.delete_Folder(store.state.selectedOrganization.identifier, type, folderId);
  await refreshFolderLists(store, type).catch((err) => {
    // The synthetics list answers 403 once no listable folder is left; the delete still succeeded.
    if (type !== "synthetics" || err?.response?.status !== 403) throw err;
    store.dispatch("setFoldersByType", { synthetics: [] });
  });
};

export const createFolder = async (store: any, data: any) => {
  const newFolder = await dashboardService.new_Folder(
    store.state.selectedOrganization.identifier,
    data,
  );
  await refreshFolderLists(store, "dashboards");
  return newFolder;
};

export const createFolderByType = async (store: any, data: any, type: any) => {
  const newFolder = await commonService.new_Folder(
    store.state.selectedOrganization.identifier,
    type,
    data,
  );
  await refreshFolderLists(store, type);
  return newFolder;
};

export const updateFolder = async (store: any, folderId: any, data: any) => {
  await dashboardService.edit_Folder(store.state.selectedOrganization.identifier, folderId, data);
  await refreshFolderLists(store, "dashboards");
};

export const updateFolderByType = async (store: any, folderId: any, data: any, type: any) => {
  await commonService.edit_Folder(
    store.state.selectedOrganization.identifier,
    type,
    folderId,
    data,
  );
  await refreshFolderLists(store, type);
};
//from dashboard id is the folder id from where the dashboard will be moved
//to dashboard id is the folder id to where the dashboard will be moved
//dashboardIds is the array of dashboard ids that will be moved
//we require from to get the latest dashboards list after moving

export const moveDashboardToAnotherFolder = async (
  store: any,
  dashboardIds: any,
  from: any,
  to: any,
) => {
  //move dashboard
  await dashboardService.move_Dashboard(
    store.state.selectedOrganization.identifier,
    dashboardIds,
    from,
    to,
  );

  //update both folders dashboard
  await getAllDashboards(store, to, true);
  await getAllDashboards(store, from, true);
};

export const moveModuleToAnotherFolder = async (
  store: any,
  data: any,
  type: any,
  folder_id?: any,
) => {
  //move alerts
  await commonService.move_across_folders(
    store.state.selectedOrganization.identifier,
    type,
    data,
    folder_id,
  );
};

export const checkIfVariablesAreLoaded = (variablesData: any): boolean => {
  if (
    variablesData?.values?.length > 0 &&
    variablesData?.values?.every((it: any) => !it.isLoading && !it.isVariableLoadingPending) &&
    !variablesData?.isVariablesLoading
  ) {
    return true;
  }
  return false;
};
