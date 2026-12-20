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

import { GPU_STATES, type ByState, type Freshness, type GpuState } from "@/services/ai_factory";

/** What every unmeasured value (`null`) renders as — never 0. */
export const NOT_MEASURED = "—";

/** Reasons in `missing` that mean money cannot be shown. */
export const MONEY_MISSING_CODES = ["rate_cards", "slas", "energy_price"] as const;

const SI_PREFIXES = ["", "k", "M", "G", "T", "P"];

const isNum = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** 1234567 → "1.23M". Only used for token counts, which span many orders of magnitude. */
export const compactNumber = (value: number | null | undefined, digits = 2): string => {
  if (!isNum(value)) return NOT_MEASURED;
  const abs = Math.abs(value);
  if (abs < 1000) return String(Number(value.toFixed(abs < 10 ? digits : 1)));
  const exp = Math.min(Math.floor(Math.log10(abs) / 3), SI_PREFIXES.length - 1);
  return `${Number((value / 1000 ** exp).toFixed(digits))}${SI_PREFIXES[exp]}`;
};

/** A number with its unit, or "—" when unmeasured: `1.4 MW`, `1.2G tokens/MWh`. */
export const withUnit = (
  value: number | null | undefined,
  unit: string,
  digits = 2,
  compact = false,
): string => {
  if (!isNum(value)) return NOT_MEASURED;
  const text = compact
    ? compactNumber(value, digits)
    : value.toLocaleString("en-US", { maximumFractionDigits: digits });
  return `${text} ${unit}`;
};

export const formatPct = (value: number | null | undefined, digits = 1): string =>
  isNum(value) ? `${value.toFixed(digits)} %` : NOT_MEASURED;

export const formatCount = (value: number | null | undefined): string =>
  isNum(value) ? Math.round(value).toLocaleString("en-US") : NOT_MEASURED;

export const formatMw = (value: number | null | undefined): string => withUnit(value, "MW");

/** Three significant digits, so a young rollup's 0.0042 MWh does not read as "0 MWh". */
export const formatMwh = (value: number | null | undefined): string => {
  const magnitude = isNum(value) && value !== 0 ? Math.floor(Math.log10(Math.abs(value))) : 0;
  return withUnit(value, "MWh", Math.min(6, Math.max(2, 2 - magnitude)));
};

export const formatKw = (value: number | null | undefined): string => withUnit(value, "kW");

export const formatTokensPerMwh = (value: number | null | undefined): string =>
  withUnit(value, "tokens/MWh", 2, true);

export const formatTokens = (value: number | null | undefined): string =>
  withUnit(value, "tokens", 2, true);

export const formatTokensPerSecond = (value: number | null | undefined): string =>
  withUnit(value, "tokens/s", 2, true);

export const formatGpuHours = (value: number | null | undefined): string =>
  withUnit(value, "GPU-h");

export const formatCelsius = (value: number | null | undefined): string =>
  isNum(value) ? `${value.toFixed(1)} °C` : NOT_MEASURED;

/** SM / tensor activity arrives as a 0–1 ratio. */
export const formatRatioPct = (value: number | null | undefined): string =>
  isNum(value) ? formatPct(value * 100, 0) : NOT_MEASURED;

export const formatPue = (value: number | null | undefined): string =>
  isNum(value) ? value.toFixed(2) : NOT_MEASURED;

/** Money is only ever shown with its currency, and only when the server sent it. */
export const formatMoney = (
  money: { amount: number | null; currency: string } | null | undefined,
  maximumFractionDigits = 0,
): string => {
  if (!money || !isNum(money.amount)) return NOT_MEASURED;
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: money.currency,
      maximumFractionDigits,
    }).format(money.amount);
  } catch {
    return `${money.amount.toFixed(maximumFractionDigits)} ${money.currency}`;
  }
};

/** Cost per 1M tokens needs cents, not whole units. */
export const formatCostPer1m = (
  amount: number | null | undefined,
  currency: string | null | undefined,
): string =>
  isNum(amount) && currency ? `${formatMoney({ amount, currency }, 3)} / 1M tokens` : NOT_MEASURED;

/** Microseconds → local "HH:MM". */
export const formatClock = (micros: number | null | undefined): string => {
  if (!isNum(micros) || micros <= 0) return NOT_MEASURED;
  const date = new Date(micros / 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/** The "data to HH:MM" stamp, or "—" when the response carried no freshness. */
export const formatDataTo = (freshness: Freshness | null | undefined): string =>
  formatClock(freshness?.data_to);

export const formatDateTime = (micros: number | null | undefined): string => {
  if (!isNum(micros) || micros <= 0) return NOT_MEASURED;
  return new Date(micros / 1000).toLocaleString();
};

/** The worst state present in `byState` (fault > throttled > idle > productive). */
export const worstStateOf = (byState: ByState | null | undefined): GpuState | null => {
  if (!byState) return null;
  return GPU_STATES.find((state) => (byState[state] ?? 0) > 0) ?? null;
};

export const sumStates = (byState: ByState | null | undefined): number =>
  byState ? GPU_STATES.reduce((acc, state) => acc + (byState[state] ?? 0), 0) : 0;

/** Colour token per state, resolved by `chartColor` for canvas and by CSS class elsewhere. */
export const STATE_COLOR_TOKEN: Record<GpuState, `--${string}`> = {
  fault: "--color-service-health-critical",
  throttled: "--color-service-health-warning",
  idle: "--color-chart-series-1",
  productive: "--color-service-health-healthy",
};

/** CSS colour of a state for HTML elements; follows the theme because it is a token reference. */
export const stateColorVar = (state: GpuState): string => `var(${STATE_COLOR_TOKEN[state]})`;

/** True when the response names a reason that makes money unavailable. */
export const isMoneyMissing = (missing: string[] | null | undefined): boolean =>
  (missing ?? []).some((code) => (MONEY_MISSING_CODES as readonly string[]).includes(code));

/** The money-related reasons actually present, in a stable order. */
export const moneyMissingCodes = (missing: string[] | null | undefined): string[] =>
  MONEY_MISSING_CODES.filter((code) => (missing ?? []).includes(code));

/** A check passes when the server-reported share is at least this. */
export const CHECK_PASS_PCT = 99;

export type CheckTone = "pass" | "fail" | "unknown";

export const checkTone = (passPct: number | null | undefined): CheckTone =>
  !isNum(passPct) ? "unknown" : passPct >= CHECK_PASS_PCT ? "pass" : "fail";

/** i18n key per `notes` code on an incident impact response. */
export const IMPACT_NOTE_KEYS = {
  multi_rack_first_row_only: "aiFactory.impact.notes.multi_rack_first_row_only",
  comparison_not_loss: "aiFactory.impact.notes.comparison_not_loss",
  energy_upper_bound: "aiFactory.impact.notes.energy_upper_bound",
  hosts_truncated: "aiFactory.impact.notes.hosts_truncated",
  window_truncated: "aiFactory.impact.notes.window_truncated",
} as const;

/** Share of `total` as a 0–100 percentage; 0 when there is nothing to share. */
export const shareOf = (part: number | null | undefined, total: number | null | undefined) =>
  isNum(part) && isNum(total) && total > 0 ? (part / total) * 100 : 0;
