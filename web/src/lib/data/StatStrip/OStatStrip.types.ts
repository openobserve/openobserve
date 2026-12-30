// Copyright 2026 OpenObserve Inc.
//
// Types for OStatCard / OStatStrip — the reusable summary-stat tiles used at the
// top of list / table / dashboard screens. `tone` is the ONE knob that drives a
// stat's colour, so the same semantic state reads the same colour everywhere.

import type { I18nText } from "@/types/i18n";

import type { IconName } from "@/lib/core/Icon/OIcon.icons";

/** Semantic colour of a stat. Maps to one icon-chip + value colour pair.
 *  `blue` / `teal` / `purple` are the decorative tones that mirror the OTag
 *  badge groups (scorerType, evalDataType, …), so a stat tile can match the
 *  chip colour of the same value exactly. */
export type StatTone =
  | "success"
  | "warning"
  | "error"
  | "primary"
  | "info"
  | "orange"
  | "blue"
  | "teal"
  | "purple"
  | "neutral";

/** How a tile renders: a summary card, a filter chip, or a flat inline KPI. */
export type StatCardVariant = "card" | "chip" | "kpi";

/** Optional delta shown beside the value (e.g. "▲ 12%"). */
export interface StatTrend {
  direction: "up" | "down" | "flat";
  /** Already-formatted delta text, e.g. "12%" or "+4". */
  label: I18nText;
  /** Colour of the trend text. Defaults to neutral. */
  tone?: StatTone;
}

export interface StatItem {
  /** Stable key for the v-for. */
  key: string;
  /** Caption beside the value (already localised by the caller). */
  label: I18nText;
  /** The number / text shown large. */
  value: string | number;
  /** The value could not be read: the tile keeps its tone instead of dimming like an empty one. */
  failed?: boolean;
  /**
   * Short qualifier beside the label, saying what the value IS when the label
   * alone is ambiguous (e.g. "wait time" under a generic "Database time").
   */
  sub?: I18nText;
  /** Show the qualifier as this small glyph instead of text; `sub` becomes its accessible name and default tooltip. */
  subIcon?: IconName;
  /** The glyph's tooltip when it should say more than `sub`. */
  subTooltip?: I18nText;
  /** Optional leading glyph, shown in a tone-coloured chip. */
  icon?: IconName;
  /** Semantic colour. Defaults to `neutral`. */
  tone?: StatTone;
  /** Optional trend delta. */
  trend?: StatTrend;
  /**
   * When set, the tile shows a thin tone-coloured proportion bar filled to
   * `value / max` (e.g. this state's share of the total). Omit for no bar.
   * Filter chips and inline KPIs draw no bars.
   */
  max?: number;
  /** Show a numeric value as "819.5K"; the exact number moves to the tooltip. */
  compactValue?: boolean;
  /**
   * When the strip is `selectable`, set this to false to make THIS tile a plain
   * display (not a clickable filter) — e.g. a "Total" tile. Defaults to true.
   */
  selectable?: boolean;
  /** What a filter chip counts; leads its tooltip, above what clicking it does. */
  description?: I18nText;
  /** A selected filter chip shows a ✕ to say a second click clears it. */
  clearable?: boolean;
  /** data-test hook for the tile root. */
  dataTest?: string;
}
