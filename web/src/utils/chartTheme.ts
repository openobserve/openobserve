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
 * Token-driven chart palette.
 *
 * Charting libraries (ECharts / Plotly) need *resolved* color strings, not CSS
 * `var()` references. `chartColor()` reads the computed value of a design token
 * off `<html>` so chart code can consume tokens without hardcoding hex or writing
 * `theme === 'dark' ? '#x' : '#y'` ternaries. Values are cached and invalidated on
 * theme change via `invalidateChartTheme()` (called from `utils/theme.ts`).
 *
 * This is one of exactly two files permitted to be theme-aware in JS (the other is
 * `composables/useTheme.ts`); everything else must go through tokens or these seams.
 */

const cache = new Map<string, string>();

// Fallback light-theme values, used when the computed value is empty — i.e. the
// token stylesheet hasn't applied yet (very early call) or there is no live CSSOM
// (jsdom unit tests / SSR). Keeps charts from rendering with empty color strings.
// These are the light-theme resolutions of the corresponding tokens.
const FALLBACKS: Record<string, string> = {
  "--color-text-heading": "#262626",
  "--color-text-body": "#404040",
  "--color-text-secondary": "#5f5f5f",
  "--color-chart-axis-text": "#5f5f5f",
  "--color-text-inverse": "#ffffff",
  "--color-border-default": "#d4d4d4",
  "--color-border-strong": "#a3a3a3",
  "--color-border-subtle": "#ededed",
  "--color-border-control": "#8a8a8a",
  "--color-surface-base": "#ffffff",
  "--color-surface-overlay": "#ffffff",
  "--color-map-card-header": "#e5e5e5",
  "--color-map-seq-1": "#05a92e",
  "--color-map-seq-2": "#819307",
  "--color-map-seq-3": "#a57c04",
  "--color-map-seq-4": "#bd6100",
  "--color-map-seq-5": "#d72601",
  "--color-status-positive": "#208a3c",
  "--color-surface-subtle": "#f5f5f5",
  "--color-white": "#ffffff",
  "--color-black": "#000000",
  "--color-tooltip-text": "#262626",
  "--color-tooltip-bg": "#ffffff",
  "--color-tooltip-border": "#ededed",
  "--color-service-health-critical": "#f5222d",
  "--color-service-health-degraded": "#faad14",
  "--color-service-health-healthy": "#52c41a",
  "--color-service-health-warning": "#fa8c16",
  // Dashboard classic series palette (light values) — so getColorPalette() has
  // sensible colors before the token stylesheet is live (jsdom / very-early render).
  "--color-chart-series-1": "#0d97a6",
  "--color-chart-series-2": "#1b812c",
  "--color-chart-series-3": "#e86113",
  "--color-chart-series-4": "#b32aa1",
  "--color-chart-series-5": "#9d8b06",
  "--color-chart-series-6": "#2d71e7",
  "--color-chart-series-7": "#df3e6f",
  "--color-chart-series-8": "#4b9d04",
  "--color-chart-series-9": "#097450",
  "--color-chart-series-10": "#708103",
  "--color-chart-series-11": "#64748b",
  "--color-chart-series-12": "#7e7367",
  // Mark-line drop shadow (light value) — dark override lives in dark.css.
  "--color-chart-markline-shadow": "rgba(255, 255, 255, 0.7)",
  // Dashboard table row-highlight palette (light values) + grid line.
  "--color-chart-table-1": "#FFCDEE",
  "--color-chart-table-2": "#FFD2D3",
  "--color-chart-table-3": "#C8FCFA",
  "--color-chart-table-4": "#B2DAFB",
  "--color-chart-table-5": "#C0E9FC",
  "--color-chart-table-6": "#FFCDE5",
  "--color-chart-table-7": "#C0EFF5",
  "--color-chart-table-8": "#FFFDBA",
  "--color-chart-table-9": "#E6F3FF",
  "--color-chart-table-10": "#F2B9B9",
  "--color-chart-table-11": "#A6E8F0",
  "--color-chart-table-12": "#C8E5FC",
  "--color-chart-table-13": "#E8A3F4",
  "--color-chart-table-14": "#C0E5E2",
  "--color-chart-table-15": "#C9FFBD",
  "--color-chart-table-16": "#F8B1C9",
  "--color-chart-table-17": "#BDDFFF",
  "--color-chart-table-18": "#D2B9FF",
  "--color-chart-table-19": "#D2EBDA",
  "--color-chart-table-20": "#C0E3C2",
  "--color-chart-table-21": "#F0F8E8",
  "--color-chart-table-22": "#FFF2CC",
  "--color-chart-table-23": "#FFE6E6",
  "--color-chart-table-24": "#E8F4FD",
  "--color-chart-gridline": "rgba(0, 10, 23, 0.09)",
  "--color-chart-band": "rgba(115, 115, 115, 0.22)",
  "--color-chart-crosshair-bg": "#525252",
  // Trace span palette (HEX/canvas variant), light values.
  "--color-trace-span-1": "#84CC16",
  "--color-trace-span-2": "#7C3AED",
  "--color-trace-span-3": "#0EA5E9",
  "--color-trace-span-4": "#D946EF",
  "--color-trace-span-5": "#A78BFA",
  "--color-trace-span-6": "#10B981",
  "--color-trace-span-7": "#22D3EE",
  "--color-trace-span-8": "#0284C7",
  "--color-trace-span-9": "#A855F7",
  "--color-trace-span-10": "#6366F1",
  "--color-trace-span-11": "#3B82F6",
  "--color-trace-span-12": "#21CB60",
  "--color-trace-span-13": "#06B6D4",
  "--color-trace-span-14": "#14B8A6",
  "--color-trace-span-15": "#818CF8",
  "--color-trace-span-16": "#8B5CF6",
  // Metric-panel text default (contrast fallback when a panel has no background).
  "--color-chart-metric-text": "#000000",
  // Brand accent (--color-primary-600), light value — metric sparkline default color.
  "--color-accent": "#5a64db",
  // Alert threshold marklines (light values from semantic.css / base.css).
  "--color-status-error-text": "#cc3645",
  "--color-status-warning-text": "#be5a13",
  // Error series in canvas charts (light value from base.css).
  "--color-severity-error-color": "#ea1a17",
  // Status accents used by SLO / health charts (light values from semantic.css, base.css).
  "--color-status-negative": "#db3b4b",
  "--color-status-success-bg": "#f2fcf3",
  "--color-status-success-text": "#20883b",
  "--color-success-200": "#bbf7d0",
  // Threshold step presets (light values from base.css).
  "--color-success-500": "#22c55e",
  "--color-amber-500": "#f59e0b",
  "--color-error-500": "#ef4444",
  // JSON syntax highlighting in dashboard field renderers (light values from base.css).
  "--color-json-boolean": "#6d28d9",
  "--color-json-key": "#b71c1c",
  "--color-json-null": "#6b7280",
  "--color-json-number": "#2563eb",
  "--color-json-object": "#4b5563",
  "--color-json-string": "#047857",
  "--color-latency-p95": "#0a4ce8",
  "--color-progress-bar-default": "#5a64db",
  "--color-progress-bar-neutral": "#a3a3a3",
  "--color-progress-bar-track": "#e5e5e5",
};

/**
 * Count of `--color-trace-span-*` palette tokens, derived from FALLBACKS so it stays
 * in sync automatically: FALLBACKS mirrors base/dark.css, so adding or removing a
 * trace-span token updates this without a hand-edited magic number. Used by
 * utils/traces/traceColors.ts for index wrapping and getAllSpanColors().
 */
export const TRACE_SPAN_COLOR_COUNT = Object.keys(FALLBACKS).filter((token) =>
  token.startsWith("--color-trace-span-"),
).length;

/** Resolve a `--color-*` (or `--text-*`) design token to its computed value. */
export function chartColor(token: `--${string}`): string {
  // No live DOM (SSR / node-env unit tests): fall back without touching the CSSOM.
  if (typeof document === "undefined" || typeof getComputedStyle === "undefined") {
    return FALLBACKS[token] ?? "";
  }
  // Keyed by mode: a chart redrawn on the isDark watch can run before invalidateChartTheme().
  const key = `${document.documentElement.classList.contains("dark") ? "d" : "l"}${token}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const computed = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
  if (computed) {
    cache.set(key, computed); // only cache real values; retry until CSS is live
    return computed;
  }
  return FALLBACKS[token] ?? "";
}

/** Clear the resolved-token cache. Call on theme change so charts pick up new values. */
export function invalidateChartTheme(): void {
  cache.clear();
}

/**
 * Resolve a NUMERIC design token (opacity, threshold, …) to a number — the number
 * version of chartColor(). The token's light/dark values live in CSS (base/dark.css),
 * so chart code branches on neither the token nor the theme. `fallback` is returned
 * when there's no live CSSOM (jsdom / node-env / SSR) or the value doesn't parse.
 */
export function chartNumber(token: `--${string}`, fallback: number): number {
  if (typeof document === "undefined" || typeof getComputedStyle === "undefined") {
    return fallback;
  }
  const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(token));
  return Number.isFinite(v) ? v : fallback;
}

// Convenience getters used by the dashboard/trace chart converters.
export const chartTextColor = (): string => chartColor("--color-text-secondary");
export const chartAxisTextColor = (): string => chartColor("--color-chart-axis-text");
export const chartAxisLine = (): string => chartColor("--color-border-default");
export const chartBg = (): string => chartColor("--color-surface-base");
export const chartGridLine = (): string => chartColor("--color-border-subtle");

// Read live, not cached: a theme preset rewrites --color-primary-* without a theme-mode change.
const liveToken = (token: `--${string}`): string =>
  typeof document === "undefined" || typeof getComputedStyle === "undefined"
    ? ""
    : getComputedStyle(document.documentElement).getPropertyValue(token).trim();

/** The one chart accent (bars, single-series marks), from the theme's --color-accent. */
export const chartAccent = (): string =>
  liveToken("--color-accent") || chartColor("--color-accent");

// Single-series marks use series slot 1 (cyan), so they never read as a second indigo accent.
export const CHART_SERIES_PRIMARY = "#0d97a6";
export const chartSeriesPrimary = (): string =>
  liveToken("--color-chart-series-1") || CHART_SERIES_PRIMARY;

/** `#rrggbb` at `alpha`, for ECharts, which cannot parse color-mix(). */
export const withAlpha = (hex: string, alpha: number): string => {
  if (!HEX_RE.test(hex)) return hex;
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 0xff}, ${(n >> 8) & 0xff}, ${n & 0xff}, ${alpha})`;
};

/** Crosshair label on the primary fill, so the pointer shares the accent hue and keeps white text at 4.5:1. */
export const chartCrosshairLabel = () => ({
  backgroundColor: liveToken("--color-button-primary") || chartAccent(),
  color: liveToken("--color-button-primary-foreground") || "#ffffff",
  fontSize: 11,
});

/** Neutral hover card shared by the logs histogram and the dashboard charts. */
export const chartTooltipStyle = () => ({
  backgroundColor: chartColor("--color-tooltip-bg"),
  borderColor: chartColor("--color-tooltip-border"),
  borderWidth: 1,
  textStyle: { color: chartColor("--color-tooltip-text"), fontSize: 12 },
});

export const HEX_RE = /^#[0-9a-f]{6}$/i;

/** WCAG relative luminance (0–1) of a `#rrggbb` hex colour. */
function relativeLuminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 0xff) / 255;
  const g = ((n >> 8) & 0xff) / 255;
  const b = (n & 0xff) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio (1–21) between two `#rrggbb` hex colours. */
function contrastRatio(a: string, b: string): number {
  const [l1, l2] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

/** `hex` mixed `amount` (0–1) of the way toward white. */
function mixToWhite(hex: string, amount: number): string {
  const n = parseInt(hex.slice(1), 16);
  const mix = (channel: number) => Math.round(channel + (255 - channel) * amount);
  const r = mix((n >> 16) & 0xff);
  const g = mix((n >> 8) & 0xff);
  const b = mix(n & 0xff);
  return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;
}

/** Single-series histogram bars: the theme accent, one step lighter on a light canvas so a wall of bars stays calm. */
export const chartSeriesSoft = (): string => {
  const accent = chartAccent();
  if (!HEX_RE.test(accent)) return accent;
  const dark =
    typeof document !== "undefined" && document.documentElement.classList.contains("dark");
  return dark ? accent : mixToWhite(accent, 0.25);
};

/** Lightens `hex` toward white in steps until it clears 3:1 contrast against `backgroundHex`, or white is reached if that ratio isn't achievable. */
export function lightenForContrast(hex: string, backgroundHex: string): string {
  if (!HEX_RE.test(hex) || !HEX_RE.test(backgroundHex)) return hex;
  // A light canvas doesn't need lightening; only a dark one can hide a dark marker colour.
  if (relativeLuminance(backgroundHex) >= 0.5) return hex;
  if (contrastRatio(hex, backgroundHex) >= 3) return hex;
  for (let amount = 0.05; amount < 1; amount += 0.05) {
    const mixed = mixToWhite(hex, amount);
    if (contrastRatio(mixed, backgroundHex) >= 3) return mixed;
  }
  return "#ffffff";
}

/** `lightenForContrast` against the chart's own canvas colour, so markers stay legible on a dark dashboard. */
export const chartMarkerColor = (hex: string): string =>
  lightenForContrast(hex, chartColor("--color-surface-base"));

// Shared fill for chart selections so the zoom brush and annotation markAreas read identically.
export const CHART_SELECTION_FILL = "rgba(0, 191, 255, 0.15)";

// echarts v6 defaults the toolbox dataZoom brush to a 50%-opaque tint that hides the chart while dragging.
export const dataZoomBrushStyle = () => ({
  borderWidth: 0,
  color: HEX_RE.test(chartAccent()) ? withAlpha(chartAccent(), 0.15) : CHART_SELECTION_FILL,
});
