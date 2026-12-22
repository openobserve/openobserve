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

import {
  FINDING_KINDS,
  type AdvisorStreamType,
  type FindingKind,
  type FindingView,
  type SensitiveHits,
} from "@/services/telemetry_advisor";
import type { TranslateFn } from "@/types/i18n";

export interface StreamRow {
  key: string;
  stream_type: AdvisorStreamType;
  stream_name: string;
  findings: FindingView[];
  /** Kinds in order of importance, each with how many findings it has. */
  kinds: { kind: FindingKind; count: number }[];
  /** The most important finding; the stream link lands on its sub tab. */
  main: FindingView;
  /** What fixing the stream saves per day, counted once. */
  volume: number;
}

const IMPORTANCE: FindingKind[] = [
  "sensitive_field",
  "unused_stream",
  "field_count",
  "unused_field",
  "index_remove",
  ...FINDING_KINDS,
];
const rank = (kind: FindingKind) => IMPORTANCE.indexOf(kind);

const sum = (items: FindingView[]) => items.reduce((total, f) => total + f.est_bytes_per_day, 0);

function toRow(findings: FindingView[]): StreamRow {
  const ordered = [...findings].sort((a, b) => rank(a.kind) - rank(b.kind));
  const counts = new Map<FindingKind, number>();
  for (const f of ordered) counts.set(f.kind, (counts.get(f.kind) ?? 0) + 1);
  const unusedStream = ordered.find((f) => f.kind === "unused_stream");
  const first = ordered[0];
  return {
    key: `${first.stream_type}/${first.stream_name}`,
    stream_type: first.stream_type,
    stream_name: first.stream_name,
    findings: ordered,
    kinds: [...counts].map(([kind, count]) => ({ kind, count })),
    main: first,
    volume: unusedStream
      ? unusedStream.est_bytes_per_day
      : sum(ordered.filter((f) => f.kind === "unused_field")),
  };
}

export function groupByStream(findings: FindingView[]): StreamRow[] {
  const groups = new Map<string, FindingView[]>();
  for (const f of findings) {
    const key = `${f.stream_type}/${f.stream_name}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  return [...groups.values()].map(toRow);
}

export const ofKind = (row: StreamRow, kind: FindingKind) =>
  row.findings.filter((f) => f.kind === kind);

/** Why each problem was found, one part per chip in the chips' order. */
export function evidenceParts(row: StreamRow, t: TranslateFn): string[] {
  const fields = (kind: FindingKind) =>
    ofKind(row, kind)
      .map((f) => f.field)
      .join(", ");
  return row.kinds.map(({ kind }) => {
    if (kind === "unused_stream") {
      const days = ofKind(row, kind)[0]?.window_days ?? 0;
      return t("telemetryAdvisor.overview.evidence.unusedStream", { days }, days);
    }
    if (kind === "sensitive_field")
      return t("telemetryAdvisor.overview.evidence.sensitive", { fields: fields(kind) });
    if (kind === "unused_field")
      return t("telemetryAdvisor.overview.evidence.unusedFields", { fields: fields(kind) });
    if (kind === "index_remove")
      return t("telemetryAdvisor.overview.evidence.indexRemove", { fields: fields(kind) });
    return ofKind(row, kind)
      .map((f) => f.evidence)
      .filter(Boolean)
      .join(" · ");
  });
}

/** Every reason, for the hover text. */
export function evidenceOf(row: StreamRow, t: TranslateFn): string {
  return evidenceParts(row, t).filter(Boolean).join(" · ");
}

/** The reasons of the chips the row shows, then a count of the rest, so text and chips match. */
export function evidenceShortOf(
  row: StreamRow,
  t: TranslateFn,
  shown = 2,
  withRest = true,
): string {
  const parts = evidenceParts(row, t);
  const rest = parts.length - shown;
  const head = parts.slice(0, shown).filter(Boolean);
  if (withRest && rest > 0)
    head.push(t("telemetryAdvisor.overview.evidence.andMore", { count: rest }));
  return head.join(" · ");
}

export function sortRows(rows: StreamRow[], by: "stream" | "volume" | undefined, desc: boolean) {
  const byName = (a: StreamRow, b: StreamRow) => a.stream_name.localeCompare(b.stream_name);
  const dir = desc ? -1 : 1;
  return [...rows].sort((a, b) =>
    by === "stream" ? dir * byName(a, b) : dir * (a.volume - b.volume) || byName(a, b),
  );
}

/** Worth opening: several findings, or personal data whose fields and patterns the row cannot show. */
export const canExpand = (row: StreamRow) =>
  row.findings.length > 1 || row.findings.some((f) => f.kind === "sensitive_field");

/** The sampled match count of a sensitive finding; the pattern name stands in when ids differ. */
export const hitsOf = (hits: SensitiveHits[] | undefined, f: FindingView) =>
  hits?.find((h) => h.field === f.field && h.pattern_id === f.pattern_id) ??
  hits?.find((h) => h.field === f.field && h.pattern_name === f.pattern_name);

export interface EvidencePart {
  id: "size" | "pattern" | "hits" | "reason";
  text: string;
}

/** Evidence of one finding, in display order; the size leads whenever the finding has one. */
export function findingEvidenceParts(
  f: FindingView,
  t: TranslateFn,
  formatSize: (bytes: number) => string,
  hitsText: string | undefined,
  reason: string,
): EvidencePart[] {
  const parts: EvidencePart[] = [];
  if (f.est_bytes_per_day > 0)
    parts.push({
      id: "size",
      text: t("telemetryAdvisor.overview.evidence.perDay", {
        size: formatSize(f.est_bytes_per_day),
      }),
    });
  if (f.kind === "sensitive_field") {
    parts.push({ id: "pattern", text: f.pattern_name ?? "" });
    if (hitsText) parts.push({ id: "hits", text: hitsText });
  } else if (reason) parts.push({ id: "reason", text: reason });
  return parts;
}
