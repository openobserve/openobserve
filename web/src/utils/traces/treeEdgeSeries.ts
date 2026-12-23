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

import { getInstanceByDom } from "echarts/core";

/** Tree View draws its call edges in this series, as cubic curves the graph series cannot draw. */
export const TREE_EDGE_SERIES_ID = "tree-edges";

/** Each datum's `value`: the cubic's four points, then how the edge is drawn. */
export const TREE_EDGE = {
  TIP: 8,
  WIDTH: 9,
  OPACITY: 10,
  DASHED: 11,
  STILL: 12,
  CALL: 13,
} as const;

/** A back edge bows off its chord by this share of the chord's length. */
const BACK_BOW = 0.35;
/** A self call's loop reaches at most this far past its disc, in layout units. */
export const TREE_LOOP_REACH = 16;
const ARROW_LENGTH = 10;
const ARROW_HALF_WIDTH = ARROW_LENGTH * 0.35;
// A loop's arrow turns no further off its axis than this.
const MAX_LOOP_ANGLE = 1.3;
// A cubic whose two control points sit `d` off its chord peaks at three quarters of `d`.
const CUBIC_PEAK = 0.75;

type Point = { x: number; y: number };
type ToPixel = (p: number[]) => number[];
type Node = Point & { symbolSize?: number };

export interface TreeEdgeDatum {
  source: string;
  target: string;
  value: number[];
}

/** Where a tree edge is drawn: `pitch` is the gap between neighbouring slots across the ranks. */
export interface TreeEdgeFrame {
  vertical: boolean;
  canvas: readonly [number, number];
  pitch: number;
}

/** One edge's look, beside the geometry `treeEdgeDatum` works out. */
export interface TreeEdgeLook {
  width: number;
  opacity: number;
  /** A flow edge: dashed, round-capped and never animated. */
  flow: boolean;
  /** A call edge dashes and flows while one of its ends is hovered. */
  call: boolean;
}

/** One tree edge's cubic in layout units: a forward edge leaves and enters flat along the rank axis,
 * a back, same-rank or self edge bows off its chord and ends in an arrowhead. */
export function treeEdgeDatum(
  edge: { from: string; to: string },
  from: Node,
  to: Node,
  frame: TreeEdgeFrame,
  look: TreeEdgeLook,
): TreeEdgeDatum {
  const { vertical } = frame;
  const along = (p: Point) => (vertical ? p.y : p.x);
  const across = (p: Point) => (vertical ? p.x : p.y);
  const at = (a: number, c: number): Point => (vertical ? { x: c, y: a } : { x: a, y: c });
  let controls: [Point, Point];
  let tip = 0;
  if (from !== to && along(to) > along(from)) {
    const mid = (along(from) + along(to)) / 2;
    controls = [at(mid, across(from)), at(mid, across(to))];
  } else {
    controls = from === to ? selfLoop(from, frame) : bow(from, to, frame);
    tip = (to.symbolSize ?? 0) / 2;
  }
  const points = [from, ...controls, to].flatMap((p) => [p.x, p.y]);
  return {
    source: edge.from,
    target: edge.to,
    value: [
      ...points,
      tip,
      look.width,
      look.opacity,
      look.flow ? 1 : 0,
      look.flow ? 1 : 0,
      look.call ? 1 : 0,
    ],
  };
}

/** Draws one datum of the tree edge series at the graph series' current pan and zoom. */
export function treeEdgeRenderer(color: string) {
  return (params: { context: { toPixel?: ToPixel } }, api: any) => {
    const v = (i: number) => Number(api.value(i));
    // The context lives for one render pass, in which the pan and zoom stay put.
    const toPixel = (params.context.toPixel ??= graphPixels(api));
    const [p0, c1, c2, p3] = [0, 2, 4, 6].map((i) => toPixel([v(i), v(i + 1)]));
    const opacity = v(TREE_EDGE.OPACITY);
    const children: any[] = [
      {
        type: "bezierCurve",
        shape: {
          x1: p0[0],
          y1: p0[1],
          cpx1: c1[0],
          cpy1: c1[1],
          cpx2: c2[0],
          cpy2: c2[1],
          x2: p3[0],
          y2: p3[1],
        },
        style: {
          fill: null,
          stroke: color,
          lineWidth: v(TREE_EDGE.WIDTH),
          opacity,
          lineDash: v(TREE_EDGE.DASHED) ? "dashed" : null,
          // The flow animation skips a round-capped line.
          lineCap: v(TREE_EDGE.STILL) ? "round" : "butt",
        },
      },
    ];
    const tip = v(TREE_EDGE.TIP);
    if (tip) {
      const scale = Math.hypot(...toPixel([v(6) + 1, v(7)]).map((c, i) => c - p3[i]));
      const points = arrowHead(p3, [c2, c1, p0], tip * scale);
      if (points)
        children.push({ type: "polygon", shape: { points }, style: { fill: color, opacity } });
    }
    return { type: "group", children };
  };
}

// The graph series owns the pan and zoom, a scale and a shift, so three points give its whole map.
const graphPixels = (api: any): ToPixel => {
  const dom = api.getZr?.()?.dom;
  const chart: any = dom ? getInstanceByDom(dom) : undefined;
  const map = (p: number[]): number[] | undefined => chart?.convertToPixel({ seriesIndex: 0 }, p);
  const [o, x, y] = [map([0, 0]), map([1, 0]), map([0, 1])];
  if (!o || !x || !y) return (p) => p;
  return ([px, py]) => [
    o[0] + px * (x[0] - o[0]) + py * (y[0] - o[0]),
    o[1] + px * (x[1] - o[1]) + py * (y[1] - o[1]),
  ];
};

// Control points move off the chord by a quarter turn of it, so the two directions of a pair part;
// the curve peaks within half a pitch, between its rows rather than on the next one.
const bow = (from: Node, to: Node, { canvas, pitch }: TreeEdgeFrame): [Point, Point] => {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  // Two nodes on one point have no chord to bow off.
  if (length < 1e-9) return [{ ...from }, { ...to }];
  const turn = { x: dy / length, y: -dx / length };
  const want = Math.min(BACK_BOW * length, pitch / 2 / CUBIC_PEAK);
  const reach = fitOffset([from, to], turn, want, canvas);
  return [from, to].map((p) => ({ x: p.x + turn.x * reach, y: p.y + turn.y * reach })) as [
    Point,
    Point,
  ];
};

// A self call loops out across the ranks (above its node in a horizontal tree, left of it in a vertical
// one), clear of the calls entering along them; the loop and its arrowhead keep within half a pitch.
const selfLoop = (node: Node, { vertical, pitch }: TreeEdgeFrame): [Point, Point] => {
  const radius = (node.symbolSize ?? 0) / 2;
  // The arrowhead lies along the line from the node's centre to the last control point, `lean` off it.
  const head = Math.hypot(radius + ARROW_LENGTH, ARROW_HALF_WIDTH);
  const lean = Math.atan2(ARROW_HALF_WIDTH, radius + ARROW_LENGTH);
  const reach = Math.min(pitch / 2, radius + TREE_LOOP_REACH);
  // The arrow turns off the axis until its head fits the half pitch.
  const angle = Math.min(
    MAX_LOOP_ANGLE,
    Math.max(Math.PI / 4, lean + Math.acos(Math.min(1, reach / head))),
  );
  const out = reach / CUBIC_PEAK;
  const side = out * Math.tan(angle);
  const along = vertical ? node.y : node.x;
  const across = (vertical ? node.x : node.y) - out;
  const at = (a: number, c: number): Point => (vertical ? { x: c, y: a } : { x: a, y: c });
  return [at(along + side, across), at(along - side, across)];
};

// The largest offset up to `want` along `dir` (or its opposite, when that leaves more room) keeping
// every point on the canvas; a bezier stays inside its control points, so its curve stays too.
const fitOffset = (
  points: Point[],
  dir: Point,
  want: number,
  [width, height]: readonly [number, number],
) => {
  const room = (sign: number) =>
    points.reduce((t, p) => {
      const limit = (pos: number, d: number, hi: number) =>
        d > 0 ? (hi - pos) / d : d < 0 ? -pos / d : Infinity;
      return Math.min(t, limit(p.x, sign * dir.x, width), limit(p.y, sign * dir.y, height));
    }, want);
  const ahead = Math.max(0, room(1));
  if (ahead >= want) return ahead;
  const behind = Math.max(0, room(-1));
  return behind > ahead ? -behind : ahead;
};

// A triangle whose point sits on the callee's disc, aimed along the curve's last tangent.
const arrowHead = (end: number[], before: number[][], inset: number) => {
  const from = before.find((p) => Math.hypot(end[0] - p[0], end[1] - p[1]) > 1e-6);
  if (!from) return null;
  const len = Math.hypot(end[0] - from[0], end[1] - from[1]);
  const ux = (end[0] - from[0]) / len;
  const uy = (end[1] - from[1]) / len;
  const tip = [end[0] - ux * inset, end[1] - uy * inset];
  const back = [tip[0] - ux * ARROW_LENGTH, tip[1] - uy * ARROW_LENGTH];
  return [
    tip,
    [back[0] - uy * ARROW_HALF_WIDTH, back[1] + ux * ARROW_HALF_WIDTH],
    [back[0] + uy * ARROW_HALF_WIDTH, back[1] - ux * ARROW_HALF_WIDTH],
  ];
};
