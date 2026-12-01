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
import { formatBytes, formatTimeWithSuffix } from "@/utils/formatters";
import type {
  DrillDownDurationUnit,
  DrillDownErrorInfo,
  DrillDownRange,
  DrillDownUnit,
} from "./types";

const TINY_SHARE = 0.001;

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

/** One side's share as shown beside a bar; unknown shares read as an upper bound. */
export const shareLabel = (t: TranslateFn, share: number | null, below?: number): I18nText => {
  if (share === null) {
    return below === undefined ? raw("—") : t("drillDown.atMost", { value: formatPercent(below) });
  }
  if (share > 0 && share < TINY_SHARE) {
    return t("drillDown.under", { value: formatPercent(TINY_SHARE) });
  }
  return raw(formatPercent(share));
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

/** Durations read like the Traces spans table ("2.27ms"), sizes as B/KB/MB; anything else stays a compact number. */
export const formatValue = (value: number | null | undefined, unit?: DrillDownUnit): string => {
  if (!unit || value === null || value === undefined || !Number.isFinite(value)) {
    return formatNumber(value);
  }
  if (unit === "bytes") return formatBytes(value);
  return formatTimeWithSuffix(value * MICROS_PER[unit]);
};
