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

import type { LocationQuery, RouteLocationRaw } from "vue-router";
import { newPaletteIntent } from "@/utils/paletteIntent";
import { CREATION_ACTIONS, type CreationAction, type CreationActionId } from "./creationActions";

const creationById = Object.fromEntries(
  CREATION_ACTIONS.map((action) => [action.id, action]),
) as Record<CreationActionId, CreationAction>;
/** Where the user is now; a create pick on that same page keeps its folder, page and filters. */
export interface CurrentRoute {
  name?: unknown;
  query: LocationQuery;
}
// The page consumes its add intent; a leftover one must not re-open a flow on the next pick.
const INTENT_KEYS = ["action", "palette_intent"];
/** A create pick on the page you are on keeps that page's folder, page and filters. */
export function keepPageState(target: RouteLocationRaw, current?: CurrentRoute): RouteLocationRaw {
  if (
    !current ||
    typeof target !== "object" ||
    !("name" in target) ||
    target.name !== current.name ||
    current.query.org_identifier !== (target.query as LocationQuery | undefined)?.org_identifier
  )
    return target;
  const kept = Object.fromEntries(
    Object.entries(current.query).filter(([key]) => !INTENT_KEYS.includes(key)),
  );
  return { ...target, query: { ...kept, ...(target.query as LocationQuery | undefined) } };
}
export function creationRoute(
  kind: CreationActionId,
  org: string,
  current?: CurrentRoute,
): RouteLocationRaw {
  return keepPageState(creationById[kind].route(org, newPaletteIntent()), current);
}
