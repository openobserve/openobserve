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

/** One label as a select value; JSON, since a key and a value may both hold `=`. */
export const labelKey = (key: string, value: string) => JSON.stringify([key, value]);

export const labelsToKeys = (labels: Record<string, string[]>): string[] =>
  Object.entries(labels).flatMap(([key, values]) => values.map((value) => labelKey(key, value)));

export function labelsFromKeys(keys: readonly string[]): Record<string, string[]> {
  const labels: Record<string, string[]> = {};
  for (const each of keys) {
    const [key, value] = JSON.parse(each) as [string, string];
    labels[key] = [...(labels[key] ?? []), value];
  }
  return labels;
}
