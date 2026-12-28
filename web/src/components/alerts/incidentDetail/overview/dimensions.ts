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

import type { IncidentAlert } from "@/services/incidents";
import type { FieldAlias } from "@/services/service_streams";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { dimensionDisplay, orderedDimensionKeys } from "@/utils/incidents/findingDimensions";

export interface OverviewDimension {
  key: string;
  label: I18nText;
  value: string;
}

/** The incident's dimensions, each named by its semantic group. */
export function incidentDimensions(
  t: TranslateFn,
  values: Record<string, string>,
  triggers: readonly IncidentAlert[],
  semanticGroups: readonly FieldAlias[],
): OverviewDimension[] {
  const names = new Map(semanticGroups.map((group) => [group.id, group.display]));
  return orderedDimensionKeys(values, triggers).map((key) => {
    const shown = dimensionDisplay(t, values, key, values[key], triggers);
    return { key, label: shown.label ?? raw(names.get(key) || key), value: shown.value };
  });
}

/** The service catalog's key for a Kubernetes place; without both parts it picks the service's own. */
export function serviceWhere(values: Record<string, string>): string | undefined {
  const cluster = values["k8s-cluster"] ?? values.k8s_cluster;
  const namespace = values["k8s-namespace"] ?? values.k8s_namespace;
  return cluster && namespace ? `k8s:${cluster}/${namespace}` : undefined;
}
