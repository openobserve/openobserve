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

/** Streams always sampled per draw by size; the rest take turns. */
const TOP_STREAMS = 20;
const ROTATION_PER_DAY = 20;

/** Analyse requests this tab started, so every sub-tab shows the same running state. */
export const analysing = reactive(new Map<string, number>());

/** Analyse requests that ended without a sample, so the page stops waiting and says so. */
export const analyseNoSample = reactive(new Set<string>());

/** A sample past this wait is not coming: the stream had no file the sampler could read. */
export const ANALYSE_WAIT_MS = 180_000;

export const analyseKey = (org: string, type: string, stream: string) => `${org}/${type}/${stream}`;

/** Days a stream outside the top 20 can wait for its turn: (streams − 20) / 20, at least one. */
export const rotationDays = (streams: number) =>
  Math.max(1, Math.ceil((streams - TOP_STREAMS) / ROTATION_PER_DAY));
