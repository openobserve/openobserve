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

const LABEL_FIELDS = ["email", "name", "id"] as const;
type LabelField = (typeof LABEL_FIELDS)[number];
export type RumSessionUserIdentity = Partial<Record<`user_${LabelField}`, string | null>>;

export function rumSessionUserIdentitySelect(schema: Record<string, unknown>): string[] {
  return LABEL_FIELDS.map((field) => {
    const column = `usr_${field}`;
    const expression = schema[column]
      ? `MAX(NULLIF(regexp_replace(CAST(${column} AS VARCHAR), '^\\s+|\\s+$', '', 'g'), ''))`
      : "CAST(NULL AS VARCHAR)";
    return `${expression} AS user_${field}`;
  });
}

export function resolveRumSessionUserLabel(identity: RumSessionUserIdentity): string | null {
  for (const field of LABEL_FIELDS) {
    const value = identity[`user_${field}`]?.trim();
    if (value) return value;
  }
  return null;
}

type RumEventIdentity = Partial<Record<`usr_${LabelField}`, unknown>> & { date?: number };

function earliestValue(rows: RumEventIdentity[], field: LabelField): string | undefined {
  let earliest: string | undefined;
  let firstDate = Infinity;
  for (const row of rows) {
    const raw = row[`usr_${field}`];
    if (typeof raw !== "string" && !(field === "id" && typeof raw === "number")) continue;
    const value = String(raw).trim();
    const date = row.date ?? Infinity;
    if (value && (!earliest || date < firstDate)) {
      earliest = value;
      firstDate = date;
    }
  }
  return earliest;
}

export function firstRumEventIdentity(
  rows: RumEventIdentity[],
  previous: RumSessionUserIdentity,
): RumSessionUserIdentity {
  for (const field of LABEL_FIELDS) {
    const key = `user_${field}` as const;
    if (previous[key]) return previous;
    const value = earliestValue(rows, field);
    if (value) return { [key]: value };
  }
  return previous;
}
