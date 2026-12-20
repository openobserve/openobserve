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

import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { timestampToTimezoneDate } from "@/utils/timezone";
import { formatBytes, formatEventCount, formatTimeWithSuffix } from "@/utils/formatters";
import type {
  DrillDownCustomSelection,
  DrillDownDurationUnit,
  DrillDownEpochUnit,
  DrillDownErrorInfo,
  DrillDownRange,
  DrillDownUnit,
} from "./types";

const percentFormats = new Map<number, Intl.NumberFormat>();
const percentFormat = (digits: number): Intl.NumberFormat => {
  let format = percentFormats.get(digits);
  if (!format) {
    format = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: digits });
    percentFormats.set(digits, format);
  }
  return format;
};

const numberFormat = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 1,
});

/** 0.18 → "18%", 0.004 → "0.4%". */
export const formatPercent = (share: number): string =>
  percentFormat(share > 0 && share < 0.01 ? 1 : 0).format(share);

export const formatNumber = (value: number | null | undefined): string =>
  value === null || value === undefined || !Number.isFinite(value)
    ? "—"
    : numberFormat.format(value);

/** Smallest percentage worth printing; anything below reads as "<0.0001%". */
const SHARE_RESOLUTION = 0.0001;

const shareFormats = {
  wide: new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }),
  narrow: new Intl.NumberFormat(undefined, { maximumSignificantDigits: 2 }),
};

/** One percent format for axes, tooltips, pointers and menus: 97.3%, 0.0091%, 0%. */
export const formatShare = (percent: number): string => {
  if (!Number.isFinite(percent) || percent === 0) return "0%";
  const size = Math.abs(percent);
  if (size < SHARE_RESOLUTION) return `<${SHARE_RESOLUTION}%`;
  return `${(size >= 1 ? shareFormats.wide : shareFormats.narrow).format(percent)}%`;
};

/** One side's share (0..1) as shown beside a bar; unknown shares read as an upper bound. */
export const shareLabel = (t: TranslateFn, share: number | null, below?: number): I18nText => {
  if (share === null) {
    return below === undefined
      ? raw("—")
      : t("drillDown.atMost", { value: formatShare(below * 100) });
  }
  return raw(formatShare(share * 100));
};

/** "18% · 3%": selection first, baseline second. */
export const pairLabel = (t: TranslateFn, selection: I18nText, baseline: I18nText): I18nText =>
  t("drillDown.pair", { selection, baseline });

export const spansDays = (range: DrillDownRange, timezone: string): boolean =>
  timestampToTimezoneDate(range.start / 1000, timezone, "yyyy-MM-dd") !==
  timestampToTimezoneDate(range.end / 1000, timezone, "yyyy-MM-dd");

/** "11/30 11:03:53 → 12:03:53", the date repeated only when the window spans days. */
export const formatChipWindow = (range: DrillDownRange, timezone: string): string => {
  const start = timestampToTimezoneDate(range.start / 1000, timezone, "MM/dd HH:mm:ss");
  const endPattern = spansDays(range, timezone) ? "MM/dd HH:mm:ss" : "HH:mm:ss";
  return `${start} → ${timestampToTimezoneDate(range.end / 1000, timezone, endPattern)}`;
};

export const formatTime = (us: number, timezone: string, withDate: boolean): string =>
  timestampToTimezoneDate(us / 1000, timezone, withDate ? "MMM dd HH:mm" : "HH:mm:ss");

/** QueryErrorState reads a trace id out of the message, in the backend's "TraceID: …" form. */
export const errorMessage = (
  info: DrillDownErrorInfo | null | undefined,
  fallback = "",
): string => {
  const message = info?.message || fallback;
  return info?.traceId ? `${message} TraceID: ${info.traceId}` : message;
};

const MICROS_PER: Record<DrillDownDurationUnit, number> = {
  ns: 0.001,
  us: 1,
  ms: 1000,
  s: 1_000_000,
};

const MILLIS_PER_EPOCH: Record<DrillDownEpochUnit, number> = {
  epoch_s: 1000,
  epoch_ms: 1,
  epoch_us: 0.001,
  epoch_ns: 0.000001,
};

const isEpochUnit = (unit: DrillDownUnit): unit is DrillDownEpochUnit => unit.startsWith("epoch_");

/** Durations read like the Traces spans table ("2.27ms"), sizes as B/KB/MB, epochs as date-times; anything else stays a compact number. */
export const formatValue = (
  value: number | null | undefined,
  unit?: DrillDownUnit,
  timezone = "UTC",
): string => {
  if (!unit || value === null || value === undefined || !Number.isFinite(value)) {
    return formatNumber(value);
  }
  if (unit === "bytes") return formatBytes(value);
  if (isEpochUnit(unit)) {
    return timestampToTimezoneDate(value * MILLIS_PER_EPOCH[unit], timezone, "MMM dd HH:mm:ss");
  }
  return formatTimeWithSuffix(value * MICROS_PER[unit]);
};

/** A legend pick, stored as field + value so the page can persist it and the SQL is rebuilt with quoting. */
export interface DrillDownValueSelection extends DrillDownCustomSelection {
  kind: "value";
  field: string;
  /** Breakdown value; "" is the empty group. */
  value: string;
}

export const isValueSelection = (
  selection: DrillDownCustomSelection | null | undefined,
): selection is DrillDownValueSelection =>
  !!selection && (selection as Partial<DrillDownValueSelection>).kind === "value";

/** A side's exact row count for one bar, short like the chips' totals; null for sampled shares, whose counts would only be guesses. */
export const formatSideCount = (
  exact: number | null,
  share: number | null,
  total: number | null,
  estimated: boolean,
): string | null => {
  if (estimated) return null;
  if (exact !== null) return formatEventCount(exact);
  return share === null || total === null ? null : formatEventCount(Math.round(share * total));
};
