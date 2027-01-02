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

import type { AlertFiring } from "@/plugins/correlation/alertSignal";
import type { FieldAlias, StreamInfo } from "@/services/service_streams";

export type TelemetryScope = "incident" | "target";
export type ScopeTargetKind = "pod" | "instance" | "host" | "node";

/** The one pod (or its like) a tab can be narrowed to. */
export interface ScopeTarget {
  kind: ScopeTargetKind;
  /** The label the firing names it by. */
  label: string;
  value: string;
  /** Other targets of this kind fired too; this is the one that fired last. */
  several: boolean;
}

export interface StreamColumn {
  name: string;
  /** The column's storage type, such as `Utf8`; empty when the schema gives none. */
  type: string;
}

/** Each stream's columns; null when its schema couldn't be read. */
export type StreamColumns = ReadonlyMap<string, StreamColumn[] | null>;

export interface NarrowedStreams {
  streams: StreamInfo[];
  /** Streams with no field for the target, so they can't be narrowed to it. */
  leftOut: string[];
}

/** Most specific first. */
const TARGET_KINDS: readonly ScopeTargetKind[] = ["pod", "instance", "host", "node"];

const FIELD_PREFIX =
  /^(?:service-|attributes-|resource-attributes-|resource-)?(?:k8s-|kubernetes-|kube-)?/;
const NOT_A_NAME = /-(?:u?id|ip|image|tags?|time|arn|labels?|type)$/;

/** `k8s_pod_name`, `kubernetes.pod.name` and `pod` are one field; `pod_uid` is another. */
const fieldId = (name: string) => {
  const id = name
    .toLowerCase()
    .replace(/[._\s]+/g, "-")
    .replace(FIELD_PREFIX, "")
    .replace(/-name$/, "");
  return id === "hostname" ? "host" : id;
};

const targetLabel = (labels: Record<string, string>, kind: ScopeTargetKind) =>
  Object.entries(labels).find(([name, value]) => !!value?.trim() && fieldId(name) === kind);

/** The pod, instance, host or node the incident fired for; null when no firing names one. */
export function scopeTarget(firings: readonly AlertFiring[]): ScopeTarget | null {
  for (const kind of TARGET_KINDS) {
    const values = new Set<string>();
    let last: { at: number; label: string; value: string } | null = null;
    for (const firing of firings) {
      const found = targetLabel(firing.labels, kind);
      if (!found) continue;
      const [label, value] = found;
      values.add(value);
      if (!last || firing.fired_at >= last.at) last = { at: firing.fired_at, label, value };
    }
    if (last) return { kind, label: last.label, value: last.value, several: values.size > 1 };
  }
  return null;
}

/** The stream's own field for the target, or null when it has none. */
function targetField(
  target: ScopeTarget,
  columns: readonly StreamColumn[],
  groups: readonly FieldAlias[],
): string | null {
  const names = columns.map((column) => column.name);
  if (names.includes(target.label)) return target.label;
  const same = names.find((name) => fieldId(name) === target.kind);
  if (same) return same;
  // An org's own spelling counts, but a group also lists ids and images, which hold other values.
  const group = groups.find(
    ({ id, fields }) => id === target.label || fields.includes(target.label),
  );
  const isName = (name: string) => !NOT_A_NAME.test(name.toLowerCase().replace(/[._]+/g, "-"));
  return group?.fields.find((field) => names.includes(field) && isName(field)) ?? null;
}

const pinned = (stream: StreamInfo, target: ScopeTarget) =>
  Object.keys(stream.filters ?? {}).find((name) => fieldId(name) === target.kind);

/** Every stream searched for the target only; null when that would narrow none of them. */
export function narrowStreams(
  streams: readonly StreamInfo[],
  target: ScopeTarget,
  columns: StreamColumns,
  groups: readonly FieldAlias[],
): NarrowedStreams | null {
  const kept: StreamInfo[] = [];
  const leftOut: string[] = [];
  let narrowed = false;
  for (const stream of streams) {
    const own = pinned(stream, target);
    if (own) {
      if (stream.filters?.[own] === target.value) kept.push(stream);
      else leftOut.push(stream.stream_name);
      continue;
    }
    const field = targetField(target, columns.get(stream.stream_name) ?? [], groups);
    if (field) {
      kept.push({ ...stream, filters: { ...stream.filters, [field]: target.value } });
      narrowed = true;
    } else leftOut.push(stream.stream_name);
  }
  return narrowed ? { streams: kept, leftOut } : null;
}
