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

import { timestampToTimezoneDate } from "@/utils/timezone";
import type { HostKind, HostStatus } from "./hostsModel";

/** An exact time with its zone, from µs. */
export const hostDate = (us: number, timezone: string) =>
  timestampToTimezoneDate(Math.floor(us / 1000), timezone, "yyyy-MM-dd HH:mm:ss ZZZZ");

export const hostStatusLabel = (status: HostStatus) =>
  status === "ACTIVE"
    ? "infra.hosts.statusActive"
    : status === "INACTIVE"
      ? "infra.hosts.statusInactive"
      : "infra.hosts.statusUnknown";

// Inactive stays grey: a node removed on purpose looks the same as a broken one.
export const hostStatusVariant = (status: HostStatus) =>
  status === "ACTIVE" ? "success-soft" : status === "INACTIVE" ? "default-soft" : "amber-soft";

export const hostKindLabel = (kind: HostKind) =>
  kind === "kubernetes" ? "infra.hosts.kindKubernetes" : "infra.hosts.kindOther";

/** Threshold tint for the % columns; the value is always printed alongside. */
export function utilizationTint(value: number | null): "" | "warn" | "critical" {
  if (value == null) return "";
  if (value >= 90) return "critical";
  if (value >= 70) return "warn";
  return "";
}
