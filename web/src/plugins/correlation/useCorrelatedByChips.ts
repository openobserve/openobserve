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

import { computed, type Ref } from "vue";
import {
  SUBJECT_BUTTONS_BY_SET,
  resolveSetId,
  type SubjectButtonSpec,
} from "@/composables/useMetricSubjectButtons";
import { groupsForChips, type FieldAlias, type StreamInfo } from "@/services/service_streams";
import { raw } from "@/types/i18n";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import type { DimensionChip } from "./CorrelationEventHeader.vue";
import { correlatedByKeys, correlatedByLabel, useLocationDimensions } from "./correlationHeader";

/** What a logs view was correlated on, as `CorrelatedLogsTable` takes it. */
export interface CorrelatedBySource {
  matchedDimensions: Record<string, string>;
  additionalDimensions?: Record<string, string>;
  matchedSetId?: string;
  chipDimensions?: Record<string, string>;
  chipGroups?: Record<string, string>;
  logStreams: StreamInfo[];
  semanticGroups?: FieldAlias[];
}

const LABEL_ACRONYMS = new Set([
  "aws",
  "ecs",
  "gcp",
  "iam",
  "vpc",
  "rds",
  "s3",
  "ec2",
  "id",
  "url",
  "uri",
  "ip",
  "dns",
  "ssl",
  "tls",
  "tcp",
  "udp",
  "api",
  "cpu",
  "gpu",
  "ram",
  "ssd",
  "hdd",
  "io",
  "k8s",
  "faas",
  "otel",
  "sql",
  "http",
  "https",
]);
const titleCaseWord = (w: string) => {
  if (!w) return w;
  if (LABEL_ACRONYMS.has(w.toLowerCase())) return w.toUpperCase();
  if (/^k8s$/i.test(w)) return "K8s";
  return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
};
const titleCase = (s: string) => s.split(/\s+/).map(titleCaseWord).join(" ");

const dimensionDisplayLabel = (key: string): string => titleCase(key.replace(/[-_.]/g, " "));

const toChipString = (v: unknown): string | null => {
  if (v == null) return null;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return null;
};

/** The "Correlated by" chips of a logs view, and the semantic groups that name them. */
export function useCorrelatedByChips(org: Ref<string>, source: CorrelatedBySource) {
  const dimensions = computed<Record<string, string>>(() => {
    const src =
      source.chipDimensions && Object.keys(source.chipDimensions).length > 0
        ? source.chipDimensions
        : { ...(source.matchedDimensions ?? {}), ...(source.additionalDimensions ?? {}) };
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(src)) {
      const text = toChipString(value);
      if (text !== null && text !== "" && text !== SELECT_ALL_VALUE) out[key] = text;
    }
    return out;
  });
  const subjectIds = computed<Set<string>>(() => {
    const canonical = source.matchedSetId ? resolveSetId(source.matchedSetId) : undefined;
    const specs = canonical ? SUBJECT_BUTTONS_BY_SET[canonical] : undefined;
    return new Set(specs?.flatMap((spec: SubjectButtonSpec) => spec.semanticIds) ?? []);
  });
  const locationIds = useLocationDimensions(org);
  const groups = computed(() => groupsForChips(source.semanticGroups ?? [], source.chipGroups));
  const chips = computed<DimensionChip[]>(() =>
    correlatedByKeys(
      Object.keys(dimensions.value).filter((key) => !subjectIds.value.has(key)),
      source.logStreams,
      groups.value,
      locationIds.value,
    ).map((key) => ({
      key,
      label: raw(correlatedByLabel(key, groups.value) ?? dimensionDisplayLabel(key)),
      value: dimensions.value[key],
      kind: "context",
      active: false,
    })),
  );
  return { chips, groups };
}
