// Copyright 2026 OpenObserve Inc.
//
// A Score Config's healthy rule as text ("≥ 0.7", "true", "low, medium").

import { gt, raw, type I18nText } from "@/types/i18n";

import type { ScoreConfig } from "@/services/online-evals.service";
import { dataTypeOf, valueOf } from "./evalEntity";
import { formatExact } from "./qualityFormat";

/** The healthy rule as text; empty when the config has no usable threshold. */
/** A numeric config's threshold as a value and a direction, for the trend's threshold line; null otherwise. */
export function numericThreshold(
  config: ScoreConfig,
): { value: number; direction: "gte" | "lte" } | null {
  const ht = valueOf<any>(config, "healthyThreshold", "healthy_threshold");
  if (dataTypeOf(config) !== "numeric" || ht?.value == null || !ht.direction) return null;
  const value = Number(ht.value);
  return Number.isFinite(value)
    ? { value, direction: ht.direction === "gte" ? "gte" : "lte" }
    : null;
}

export function thresholdForConfig(config: ScoreConfig): { label: I18nText } {
  const ht = valueOf<any>(config, "healthyThreshold", "healthy_threshold");
  const type = dataTypeOf(config);
  if (!ht) return { label: raw("") };

  if (type === "numeric") {
    if (ht.value === undefined || ht.value === null || !ht.direction) return { label: raw("") };
    const value = Number(ht.value);
    // Exact, never rounded: a rounded rule would contradict the scores it classifies.
    const shown = Number.isFinite(value) ? formatExact(value) : String(ht.value);
    return { label: raw(`${ht.direction === "gte" ? "≥" : "≤"} ${shown}`) };
  }

  if (type === "categorical") {
    const list: unknown = ht.healthy_categories ?? ht.healthyCategories;
    if (!Array.isArray(list)) return { label: raw("") };
    // A missing list means no threshold, but the backend marks every score unhealthy for an empty one, so the rule says so.
    return { label: list.length ? raw(list.join(", ")) : gt("onlineEvals.quality.noHealthyValue") };
  }

  if (type === "boolean") {
    const healthy = ht.healthy_value ?? ht.healthyValue;
    if (healthy === undefined || healthy === null) return { label: raw("") };
    return { label: raw(String(healthy === true || healthy === "true")) };
  }

  return { label: raw("") };
}

/** Whether a recorded value meets the config's healthy rule; null when the config has no usable rule or the value is absent. */
export function scoreHealthy(config: ScoreConfig, row: Record<string, unknown>): boolean | null {
  const ht = valueOf<Record<string, unknown>>(config, "healthyThreshold", "healthy_threshold");
  if (!ht) return null;
  const type = dataTypeOf(config);
  if (type === "numeric") {
    const rule = numericThreshold(config);
    const value = Number(row.value_numeric);
    if (!rule || row.value_numeric === null || row.value_numeric === "" || !Number.isFinite(value))
      return null;
    return rule.direction === "gte" ? value >= rule.value : value <= rule.value;
  }
  if (type === "categorical") {
    const list: unknown = ht.healthy_categories ?? ht.healthyCategories;
    const value = row.value_categorical;
    if (!Array.isArray(list) || typeof value !== "string" || !value) return null;
    return list.includes(value);
  }
  if (type === "boolean") {
    const healthy = ht.healthy_value ?? ht.healthyValue;
    const value = row.value_boolean;
    if (
      healthy === undefined ||
      healthy === null ||
      value === undefined ||
      value === null ||
      value === ""
    )
      return null;
    return String(value) === String(healthy === true || healthy === "true");
  }
  return null;
}
