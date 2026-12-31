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

import type { RouteLocationRaw } from "vue-router";

let streamPick: { page: string; stream: string } | null = null;
/** Marks a stream picked in Command K, so an open page applies it even when its URL already names it. */
export function markStreamPick(route: RouteLocationRaw | null) {
  streamPick = null;
  if (!route || typeof route !== "object" || !("name" in route)) return;
  const stream = "query" in route ? route.query?.stream : undefined;
  if ((route.name === "logs" || route.name === "traces") && typeof stream === "string")
    streamPick = { page: route.name, stream };
}
export function isStreamPick(page: string, stream: unknown): boolean {
  return streamPick?.page === page && streamPick.stream === stream;
}
