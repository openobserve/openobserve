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
 * Field categorisation for the field sidebar.
 *
 * Priority order:
 *   1. Org semantic group  (FieldAlias exact match)
 *   2. Dot-namespace prefix  ("aws.region" → "aws")
 *   3. Underscore-namespace prefix — dynamically discovered from the field set
 *      (any prefix shared by ≥ MIN_PREFIX_FIELDS fields qualifies)
 *   4. Other  (the type icon on each row already says its type)
 */

import { gt, type I18nKey } from "@/types/i18n";
import type { FieldAlias } from "@/services/service_streams";
import type { FieldGroupingConfig } from "@/composables/useServiceCorrelation";

export type StreamType = "logs" | "traces" | "metrics" | string;

// ---------------------------------------------------------------------------
// Fallback group keys
// ---------------------------------------------------------------------------

export const CATEGORY = {
  PINNED: "pinned",
  OTHER: "other",
} as const;

export type Category = (typeof CATEGORY)[keyof typeof CATEGORY];

// Labels for the fixed bucket keys — these never come from the remote config.
// Translated entries are getters: this object is module scope, so a resolved
// string would freeze at the boot locale.
const CATEGORY_LABELS: Record<string, string> = {
  get [CATEGORY.PINNED]() {
    return gt("common.keyFields");
  },
  get [CATEGORY.OTHER]() {
    return gt("common.other");
  },
};

// Known group keys with the server's English default; only that default gives way to the user's language.
const KNOWN_GROUP_LABELS: Record<string, [I18nKey, string]> = {
  http: ["search.fieldGroup.http", "HTTP"],
  db: ["search.fieldGroup.db", "Database"],
  net: ["search.fieldGroup.net", "Network"],
  trace: ["search.fieldGroup.trace", "Tracing"],
  messaging: ["search.fieldGroup.messaging", "Messaging"],
  k8s: ["search.fieldGroup.k8s", "Kubernetes"],
  container: ["search.fieldGroup.container", "Container"],
  cloud: ["search.fieldGroup.cloud", "Cloud"],
  process: ["search.fieldGroup.process", "Process"],
  runtime: ["search.fieldGroup.runtime", "Runtime"],
  host: ["search.fieldGroup.host", "Host"],
  system: ["search.fieldGroup.system", "System"],
  app: ["search.fieldGroup.app", "Application"],
  service: ["search.fieldGroup.service", "Service"],
  server: ["search.fieldGroup.server", "Server"],
  client: ["search.fieldGroup.client", "Client"],
  error: ["search.fieldGroup.error", "Error"],
  code: ["search.fieldGroup.code", "Code"],
  node: ["search.fieldGroup.node", "Node"],
  body: ["search.fieldGroup.body", "Body"],
  common: ["search.fieldGroup.common", "Common"],
  observability: ["search.fieldGroup.observability", "Observability"],
};

// Normalise a raw prefix to its canonical group key via the fetched grouping config.
function canonicalise(prefix: string, grouping?: FieldGroupingConfig | null): string {
  return grouping?.prefix_aliases?.[prefix] ?? prefix;
}

// ---------------------------------------------------------------------------
// SemanticIndex
// ---------------------------------------------------------------------------

export interface SemanticIndex {
  /** field name (lowercase) → group key */
  fieldToGroup: Map<string, string>;
  /** group key → display label */
  groupLabels: Map<string, string>;
  /** ordered list of group keys (API order) */
  groupOrder: string[];
  /** fetched grouping config (prefix aliases + group labels); null = use hardcoded fallbacks */
  grouping: FieldGroupingConfig | null;
}

/**
 * Build a SemanticIndex from the org's FieldAlias list.
 * All aliases sharing the same `alias.group` parent collapse into one group key.
 * Pass `grouping` from the fetched field_grouping settings key to replace the
 * hardcoded PREFIX_CANONICAL and GROUP_LABELS maps.
 */
export function buildSemanticIndex(
  aliases: FieldAlias[],
  grouping?: FieldGroupingConfig | null,
): SemanticIndex {
  const g = grouping ?? null;
  const fieldToGroup = new Map<string, string>();
  const groupLabels = new Map<string, string>();
  const groupOrder: string[] = [];

  for (const alias of aliases) {
    const rawKey = (alias.group || alias.id).toLowerCase();
    const groupKey = canonicalise(rawKey, g);

    if (!groupLabels.has(groupKey)) {
      const label =
        g?.group_labels?.[groupKey] ??
        (alias.group
          ? alias.group.charAt(0).toUpperCase() + alias.group.slice(1)
          : groupKey.charAt(0).toUpperCase() + groupKey.slice(1));
      groupLabels.set(groupKey, label);
      groupOrder.push(groupKey);
    }

    for (const field of alias.fields) {
      fieldToGroup.set(field.toLowerCase(), groupKey);
    }
  }

  return { fieldToGroup, groupLabels, groupOrder, grouping: g };
}

// ---------------------------------------------------------------------------
// Dynamic prefix discovery
//
// Given the actual field names in the stream, find underscore-prefixes that
// appear on at least MIN_PREFIX_FIELDS fields.  This catches prefixes like
// "body_" that aren't in any static list but are clearly a namespace.
// ---------------------------------------------------------------------------

const MIN_PREFIX_FIELDS = 2;

/**
 * Scan fieldNames and return the set of underscore-prefixes that qualify as
 * a dynamic group (appear on ≥ MIN_PREFIX_FIELDS distinct fields).
 * Already-dot-namespaced fields are excluded (handled in tier 2a).
 */
export function discoverPrefixes(
  fieldNames: string[],
  grouping?: FieldGroupingConfig | null,
): Set<string> {
  const counts = new Map<string, number>();

  for (const name of fieldNames) {
    const lower = name.toLowerCase();
    if (lower.includes(".")) continue; // dot-namespaced — handled elsewhere
    const us = lower.indexOf("_");
    if (us <= 0) continue;
    const prefix = canonicalise(lower.slice(0, us), grouping);
    counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  }

  const result = new Set<string>();
  Array.from(counts.entries()).forEach(([prefix, count]) => {
    if (count >= MIN_PREFIX_FIELDS) result.add(prefix);
  });
  return result;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Resolve the group key for a field.
 *
 * @param fieldName       - raw field name
 * @param index           - pre-built SemanticIndex, or null
 * @param dynamicPrefixes - set returned by discoverPrefixes(), or null
 */
export function resolveFieldGroup(
  fieldName: string,
  index: SemanticIndex | null,
  dynamicPrefixes: Set<string> | null = null,
): string {
  const lower = fieldName.toLowerCase();

  // 1. Org semantic group
  if (index) {
    const group = index.fieldToGroup.get(lower);
    if (group) return group;
  }

  // 2a. Dot-namespace prefix  ("aws.region" → "aws", "kubernetes.pod" → "k8s")
  const dot = lower.indexOf(".");
  if (dot > 0) return canonicalise(lower.slice(0, dot), index?.grouping);

  // 2b. Underscore-namespace prefix — canonical + dynamic discovery
  const us = lower.indexOf("_");
  if (us > 0) {
    const canonical = canonicalise(lower.slice(0, us), index?.grouping);
    if (dynamicPrefixes?.has(canonical)) return canonical;
  }

  // 2c. Field name is itself a known group key (e.g. "body" matching the "body" prefix group)
  if (dynamicPrefixes?.has(canonicalise(lower, index?.grouping)))
    return canonicalise(lower, index?.grouping);

  return CATEGORY.OTHER;
}

/**
 * Display label for a group key: an org-set label first, the translation of a known group
 * over its English default, then CATEGORY_LABELS, then the capitalised key.
 */
export function getGroupLabel(groupKey: string, index: SemanticIndex | null): string {
  const label = index?.groupLabels.get(groupKey) || index?.grouping?.group_labels?.[groupKey];
  const known = Object.hasOwn(KNOWN_GROUP_LABELS, groupKey) ? KNOWN_GROUP_LABELS[groupKey] : null;
  const lower = label?.toLowerCase();
  // A capitalised key is the index's own fallback, not a label the org chose.
  if (known && (!lower || lower === groupKey || lower === known[1].toLowerCase()))
    return gt(known[0]);
  if (label) return label;
  if (groupKey in CATEGORY_LABELS) return CATEGORY_LABELS[groupKey];
  return groupKey.charAt(0).toUpperCase() + groupKey.slice(1);
}

/**
 * Sort order for a group key.
 * Semantic index groups come first (API order), dynamic groups in the middle,
 * the Other group trails at the end.
 */
export function groupSortOrder(groupKey: string, index: SemanticIndex | null): number {
  if (groupKey === CATEGORY.PINNED) return -1;

  if (groupKey === CATEGORY.OTHER) return 999;

  if (index) {
    const pos = index.groupOrder.indexOf(groupKey);
    if (pos !== -1) return pos;
  }

  // Dynamic prefix groups — alphabetical, after semantic groups
  return 500;
}

// ---------------------------------------------------------------------------
// Shared grouping pipeline — call from logs and traces extractFields
// ---------------------------------------------------------------------------

export interface FieldObj {
  name: string;
  dataType: string;
  ftsKey: boolean;
  isSchemaField: boolean;
  showValues: boolean;
  isInterestingField: boolean;
  group: string;
  streams: string[];
  label?: boolean;
  [key: string]: unknown;
}

/**
 * Bucket `fields` by semantic group, sort groups, and inject label header rows.
 *
 * Returns a new ordered array: [labelRow, ...fieldsInGroup, labelRow, ...].
 * Already-label rows in the input are skipped (idempotent).
 *
 * When `index` is null, returns the input array unchanged (flat fallback).
 */
export function applyFieldGrouping(
  fields: FieldObj[],
  index: SemanticIndex | null,
  keyFieldSet: Set<string>,
  keyGroupSet: Set<string>,
): FieldObj[] {
  if (!index || !fields.length) return fields;

  const allNames = fields.filter((f) => !f.label).map((f) => f.name);
  const dynamicPrefixes = discoverPrefixes(allNames, index.grouping);

  const groupBuckets = new Map<string, FieldObj[]>();

  for (const f of fields) {
    if (f.label) continue; // skip existing label rows

    const resolvedGroup = resolveFieldGroup(f.name, index, dynamicPrefixes);
    const lower = f.name.toLowerCase();
    const semanticGroup = index.fieldToGroup.get(lower) ?? null;
    const us = lower.indexOf("_");
    const rawPrefix = us > 0 ? lower.slice(0, us) : "";
    const isKeyField =
      keyFieldSet.has(lower) ||
      keyGroupSet.has(resolvedGroup) ||
      (rawPrefix !== "" && keyGroupSet.has(rawPrefix)) ||
      (semanticGroup !== null && keyGroupSet.has(semanticGroup));

    const g = isKeyField ? CATEGORY.PINNED : resolvedGroup;
    const updated = { ...f, group: g };

    if (!groupBuckets.has(g)) groupBuckets.set(g, []);
    groupBuckets.get(g)!.push(updated);
  }

  const sortedGroups = Array.from(groupBuckets.keys()).sort(
    (a, b) => groupSortOrder(a, index) - groupSortOrder(b, index),
  );
  // A lone Other header names nothing, so the list stays flat.
  if (sortedGroups.length === 1 && sortedGroups[0] === CATEGORY.OTHER) {
    return groupBuckets.get(CATEGORY.OTHER)!;
  }

  const result: FieldObj[] = [];
  for (const groupKey of sortedGroups) {
    const groupFields = groupBuckets.get(groupKey)!;
    if (!groupFields.length) continue;
    result.push(
      {
        name: getGroupLabel(groupKey, index),
        label: true,
        ftsKey: false,
        isSchemaField: false,
        showValues: false,
        group: groupKey,
        isExpanded: false,
        streams: [],
        isInterestingField: false,
        dataType: "",
      } as FieldObj,
      ...groupFields,
    );
  }
  return result;
}

export interface StreamGroupLabels {
  common: string;
  stream: (name: string) => string;
}

const COMMON_GROUP = "common";

// Prefixed so a stream named like the common group still gets its own group and collapse state.
const streamGroupKey = (stream: string): string => `stream:${stream}`;

// Without a semantic index a key field is one the org names, or one whose prefix names a key group.
function isKeyFieldName(name: string, keyFieldSet: Set<string>, keyGroupSet: Set<string>): boolean {
  const lower = name.toLowerCase();
  const us = lower.indexOf("_");
  const rawPrefix = us > 0 ? lower.slice(0, us) : "";
  return keyFieldSet.has(lower) || (rawPrefix !== "" && keyGroupSet.has(rawPrefix));
}

function headerRow(group: string, name: string): FieldObj {
  return {
    name,
    label: true,
    ftsKey: false,
    isSchemaField: false,
    showValues: false,
    group,
    isExpanded: false,
    streams: [],
    isInterestingField: false,
    dataType: "",
  } as FieldObj;
}

/** Multi-stream layout: "Common fields" (in two or more selected streams) first, then one group per stream with its own fields. */
export function applyStreamGrouping(
  fields: FieldObj[],
  streams: string[],
  keyFieldSet: Set<string>,
  keyGroupSet: Set<string>,
  labels: StreamGroupLabels,
): FieldObj[] {
  const rows = fields.filter((f) => !f.label);
  const shared = (f: FieldObj) => streams.filter((stream) => f.streams.includes(stream)).length > 1;
  const common = rows.filter(shared);
  const keyed = common.filter((f) => isKeyFieldName(f.name, keyFieldSet, keyGroupSet));
  const rest = common.filter((f) => !isKeyFieldName(f.name, keyFieldSet, keyGroupSet));
  const result: FieldObj[] = [];
  if (common.length) {
    result.push(
      headerRow(COMMON_GROUP, labels.common),
      ...[...keyed, ...rest].map((f) => ({ ...f, group: COMMON_GROUP })),
    );
  }
  const placed = new Set(common.map((f) => f.name));
  for (const stream of streams) {
    const own = rows.filter((f) => !placed.has(f.name) && f.streams.includes(stream));
    if (!own.length) continue;
    own.forEach((f) => placed.add(f.name));
    const group = streamGroupKey(stream);
    result.push(headerRow(group, labels.stream(stream)), ...own.map((f) => ({ ...f, group })));
  }
  return result;
}
