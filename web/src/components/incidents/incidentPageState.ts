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

import type { LocationQuery, Router } from "vue-router";

const incidentViews = ["respond", "investigate", "review"] as const;
const subStateKeys = ["run", "hyp", "ev", "context", "tab", "section"] as const;

export type IncidentView = (typeof incidentViews)[number];
type IncidentSubState = Partial<Record<(typeof subStateKeys)[number], string | null>>;

export function parseIncidentUrl(query: LocationQuery) {
  const view = incidentViews.find((candidate) => candidate === query.view) ?? "respond";
  const subState: IncidentSubState = {};
  for (const key of subStateKeys) {
    const value = query[key];
    if (typeof value === "string") subState[key] = value;
  }
  return { view, ...subState };
}

export function setIncidentView(router: Router, view: IncidentView) {
  const { hash, query } = router.currentRoute.value;
  return router.push({ hash, query: { ...query, view } });
}

export function replaceIncidentSubState(router: Router, changes: IncidentSubState) {
  const query = { ...router.currentRoute.value.query };
  for (const key of subStateKeys) {
    const value = changes[key];
    if (value === null) delete query[key];
    else if (value !== undefined) query[key] = value;
  }
  return router.replace({ hash: router.currentRoute.value.hash, query });
}

export function incidentListLocation(query: LocationQuery, org: string) {
  const listQuery: LocationQuery = { ...query, org_identifier: org };
  for (const key of subStateKeys) delete listQuery[key];
  if (incidentViews.some((view) => view === listQuery.view)) delete listQuery.view;
  return { name: "incidentList", query: listQuery };
}
