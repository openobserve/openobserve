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

/**
 * The dashboards embedded as AI Factory tabs and the links into them. A link carries the
 * shared scope plus the dashboard's own `var-<name>` variables, which the dashboard reads
 * from the URL; an entity the dashboard has no variable for is simply not passed.
 */

import { scopeQuery } from "@/composables/aiFactory/useAiFactoryScope";

/** A location the router takes: the named tab, the shared scope, and the dashboard's variables. */
export interface AiFactoryDashboardLocation {
  name: string;
  query: Record<string, string>;
}

const link = (
  route: string,
  scope: Record<string, unknown>,
  variables: Record<string, string | undefined>,
  dashboardTab?: string,
): AiFactoryDashboardLocation => {
  const query: Record<string, string> = scopeQuery(scope);
  if (dashboardTab) query.tab = dashboardTab;
  for (const [name, value] of Object.entries(variables)) {
    if (value) query[`var-${name}`] = value;
  }
  return { name: route, query };
};

/** Facility's `rack` variable holds the BMS rack location id. */
export const facilityLink = (
  scope: Record<string, unknown>,
  target: { rack?: string; tab?: "racks" | "energy_pue" } = {},
) => link("aiFactoryFacility", scope, { rack: target.rack }, target.tab);

export const gpuFleetLink = (scope: Record<string, unknown>, target: { host?: string }) =>
  link("aiFactoryGpuFleet", scope, { hostname: target.host });

/** Fabric's `leaf` variable is the leaf switch's `node_desc`. */
export const fabricLink = (scope: Record<string, unknown>, target: { leaf?: string }) =>
  link("aiFactoryFabric", scope, { leaf: target.leaf });

export const computeTraysLink = (scope: Record<string, unknown>, target: { host?: string }) =>
  link("aiFactoryComputeTrays", scope, { hostname: target.host });
