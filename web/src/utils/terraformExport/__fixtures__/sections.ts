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

import type { ProjectSection } from "../generateProject";
import { RESOURCE_TYPES, toItems } from "../resourceTypes";
import { FIXTURES } from "./apiObjects";

/** Every type's fixture objects as the page hands them to the generator once they are read. */
export function fixtureSections(org = "default", only?: readonly string[]): ProjectSection[] {
  return RESOURCE_TYPES.filter((def) => !only || only.includes(def.type)).map((def) => {
    const fixtures = FIXTURES[def.type] ?? [];
    const items = toItems(
      def,
      fixtures.map((f) => f.row),
      org,
    );
    const objects = new Map<string, unknown>();
    for (const item of items) {
      const fixture = fixtures.find((f) => f.row === item.row);
      objects.set(
        item.id,
        fixture?.detail
          ? { ...fixture.detail, folder_id: item.folder ?? fixture.detail.folder_id }
          : item.row,
      );
    }
    return { def, items, objects };
  });
}
