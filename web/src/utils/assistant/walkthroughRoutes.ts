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

import type { RouteTarget } from "@/composables/assistant/pure";

export type ListPage =
  "streams" | "alerts" | "dashboards" | "incidents" | "pipelines" | "functions";

const LIST_PAGES: Readonly<Record<string, ListPage>> = {
  StreamList: "streams",
  ListAlerts: "alerts",
  SearchAlerts: "alerts",
  ListDashboards: "dashboards",
  ListIncidents: "incidents",
  ListPipelines: "pipelines",
  listPipelines: "pipelines",
  listFunctions: "functions",
};

const PAGE_ROUTES: Readonly<Record<ListPage, string>> = {
  streams: "logstreams",
  alerts: "alertList",
  dashboards: "dashboards",
  incidents: "incidentList",
  pipelines: "pipelines",
  functions: "functionList",
};

// These pages open on one folder, which their URL names.
const FOLDER_PAGES: ReadonlySet<ListPage> = new Set(["alerts", "dashboards"]);

/** The page that lists everything a listing step showed the first rows of; null for other tools. */
export function listPageOf(
  tool: string,
  org: string,
  folder?: string,
): { page: ListPage; route: RouteTarget } | null {
  const page = LIST_PAGES[tool.replace(/^o2_/, "")];
  if (!page) return null;
  const query = { org_identifier: org, ...(folder && FOLDER_PAGES.has(page) && { folder }) };
  return { page, route: { name: PAGE_ROUTES[page], query } };
}
