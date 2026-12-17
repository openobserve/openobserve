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

import type { ScoreConfig } from "@/services/online-evals.service";
import type { ScoreDropRule } from "@/utils/alerts/aiAgentsPack";
import { dataTypeOf, entityId, valueOf } from "./evalEntity";
import { numericThreshold } from "./scoreThreshold";

/** A config's healthy rule for the score drop alert; null when it has none, since then nothing fails. */
export function scoreDropRule(config: ScoreConfig): ScoreDropRule | null {
  const configId = entityId(config);
  if (!configId) return null;
  const type = dataTypeOf(config);
  if (type === "numeric") {
    const rule = numericThreshold(config);
    return rule && { configId, kind: "numeric", ...rule };
  }
  const ht = valueOf<Record<string, unknown>>(config, "healthyThreshold", "healthy_threshold");
  if (!ht) return null;
  if (type === "boolean") {
    const healthy = ht.healthy_value ?? ht.healthyValue;
    if (healthy === undefined || healthy === null) return null;
    return { configId, kind: "boolean", healthy: healthy === true || healthy === "true" };
  }
  if (type === "categorical") {
    const list = ht.healthy_categories ?? ht.healthyCategories;
    if (!Array.isArray(list)) return null;
    return { configId, kind: "categorical", healthy: list.map(String) };
  }
  return null;
}

export function scoreDropRules(configs: readonly ScoreConfig[]): ScoreDropRule[] {
  return configs.map(scoreDropRule).filter((r): r is ScoreDropRule => r !== null);
}
