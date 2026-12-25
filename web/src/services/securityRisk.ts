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

import http from "./http";
import type { EntityKind } from "@/utils/security/streamPlan";

/** An entity's stored risk as a read surface shows it, decayed to the time of the read. */
export interface EntityRisk {
  score: number;
  /** Points counted within the notable window. */
  windowPoints: number;
  tactics: string[];
  sources: string[];
  /** Microseconds. */
  lastContributionAt: number;
  lastNotableAt: number | null;
}

/** One `_o2_siem_risk` row: a firing's counted points on the entity. */
export interface RiskEvent {
  /** Microseconds. */
  _timestamp: number;
  alert_id?: string;
  alert_name?: string;
  rule?: string;
  level?: string;
  points?: number;
  base_points?: number;
  /** Comma-separated modifiers that raised the points. */
  reasons?: string;
  /** Comma-separated ATT&CK tactics. */
  tactics?: string;
  source?: string;
  score?: number;
  notable?: boolean;
  notable_rules?: string;
}

export interface EntityRiskResponse {
  kind: EntityKind;
  /** The identity the asked value resolved to. */
  identity: string;
  risk: EntityRisk | null;
  history: RiskEvent[];
  /** The history could not be read in full. */
  partial: boolean;
}

const securityRisk = {
  entity: (org: string, kind: EntityKind, value: string, days: number) =>
    http().get<EntityRiskResponse>(
      `/api/${org}/security/risk/entities/${kind}/${encodeURIComponent(value)}`,
      { params: { days } },
    ),
};

export default securityRisk;
