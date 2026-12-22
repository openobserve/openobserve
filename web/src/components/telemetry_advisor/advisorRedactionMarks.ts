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

import { reactive } from "vue";
import type { FindingView } from "@/services/telemetry_advisor";

type MarkedFinding = Pick<FindingView, "finding_key" | "measured_at">;

// No field of a finding says a redaction was saved, so the mark lives until the page reloads.
const marks = reactive(new Set<string>());

/** A finding from a newer sample gets a new key, so an old mark never covers it. */
const keyOf = (org: string, finding: MarkedFinding) =>
  JSON.stringify([org, finding.finding_key, finding.measured_at]);

export const isRedactionSet = (org: string, finding: MarkedFinding) =>
  marks.has(keyOf(org, finding));
export const markRedactionSet = (org: string, finding: MarkedFinding) =>
  marks.add(keyOf(org, finding));
