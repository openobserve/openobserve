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

import type { QueryAnnotationMarker } from "@/ts/interfaces/dashboard";

/** Crowding is judged over stretches this wide, about the reach of a chart's finest detail. */
const BUCKET_PX = 16;
const LINE_INK_PX = 1.5;
const BAND_EDGE_INK_PX = 1;
/** How much of its own width a band's hatched fill covers, compared with a solid one. */
const BAND_FILL_WEIGHT = 0.25;
/** The share of the plot markers may cover before the series behind them stops being readable. */
const MAX_INK_SHARE = 0.28;
const MIN_OPACITY = 0.03;

interface MarkerSpan {
  from: number;
  to: number;
  isBand: boolean;
}

/**
 * Fades the markers that would together cover the series; sparse ones are left alone.
 * Returns the same array when nothing is crowded, so the caller does not redraw.
 */
export const fadeCrowdedMarkers = (
  markers: QueryAnnotationMarker[],
  range: { start: number; end: number },
  widthPx: number,
): QueryAnnotationMarker[] => {
  const duration = range.end - range.start;
  if (markers.length < 2 || !(duration > 0) || !(widthPx > 0)) return markers;

  const bucketCount = Math.max(1, Math.round(widthPx / BUCKET_PX));
  const bucketPx = widthPx / bucketCount;
  const ink = new Array<number>(bucketCount).fill(0);
  const widestFill = new Array<number>(bucketCount).fill(0);
  const toPx = (time: number) => ((time - range.start) / duration) * widthPx;
  const bucketOf = (px: number) => Math.min(bucketCount - 1, Math.floor(px / bucketPx));

  const spans = markers.map((marker): MarkerSpan | null => {
    const from = toPx(marker.start_time);
    const to = marker.end_time ? toPx(marker.end_time) : from;
    if (!(to >= 0 && from <= widthPx)) return null;
    return { from: Math.max(0, from), to: Math.min(widthPx, to), isBand: !!marker.end_time };
  });

  spans.forEach((span) => {
    if (!span) return;
    if (!span.isBand) {
      ink[bucketOf(span.from)] += LINE_INK_PX;
      return;
    }
    ink[bucketOf(span.from)] += BAND_EDGE_INK_PX;
    ink[bucketOf(span.to)] += BAND_EDGE_INK_PX;
    for (let bucket = bucketOf(span.from); bucket <= bucketOf(span.to); bucket++) {
      const left = Math.max(span.from, bucket * bucketPx);
      const right = Math.min(span.to, (bucket + 1) * bucketPx);
      const fill = Math.max(0, right - left) * BAND_FILL_WEIGHT;
      ink[bucket] += fill;
      widestFill[bucket] = Math.max(widestFill[bucket], fill);
    }
  });

  // One band is readable by design, so only what piles up on top of it counts as a crowd.
  const ownShare = ink.map((value, bucket) => (value - widestFill[bucket]) / bucketPx);
  // A crowd that ends inside a bucket leaves it half empty; its neighbour's share keeps the fade even up to the edge.
  const share = ownShare.map((value, bucket) =>
    Math.max(value, ownShare[bucket - 1] ?? 0, ownShare[bucket + 1] ?? 0),
  );

  let crowded = false;
  const faded = markers.map((marker, index) => {
    const span = spans[index];
    if (!span) return marker;
    const covered = share.slice(bucketOf(span.from), bucketOf(span.to) + 1);
    const average = covered.reduce((sum, value) => sum + value, 0) / covered.length;
    if (average <= MAX_INK_SHARE) return marker;
    crowded = true;
    return { ...marker, opacity: Math.max(MIN_OPACITY, MAX_INK_SHARE / average) };
  });
  return crowded ? faded : markers;
};

const dropLineEnds = (item: any) => {
  if (Array.isArray(item) || item?.xAxis == null || !item.annotationDetails?.opacity) return item;
  const { xAxis, ...line } = item;
  return [
    { ...line, coord: [xAxis, -Infinity], symbolSize: 0 },
    { coord: [xAxis, Infinity], symbolSize: 0 },
  ];
};

/**
 * Takes the end symbols off faded lines: wider than the lines, they would still join into a solid strip.
 * ECharts styles the far end of a one-value line for the whole series only, so these spell out both ends.
 */
export const dropCrowdedLineEnds = <T>(converted: T): T => {
  const options = (converted as { options?: any } | undefined)?.options;
  if (!Array.isArray(options?.series)) return converted;
  let dropped = false;
  const series = options.series.map((entry: any) => {
    const data = entry?.markLine?.data;
    if (!Array.isArray(data)) return entry;
    const next = data.map(dropLineEnds);
    if (next.every((item, index) => item === data[index])) return entry;
    dropped = true;
    return { ...entry, markLine: { ...entry.markLine, data: next } };
  });
  return dropped ? { ...converted, options: { ...options, series } } : converted;
};
