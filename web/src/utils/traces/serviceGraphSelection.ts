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

import type { ECharts } from "echarts";
import {
  FADED_EDGE_OPACITY,
  FADED_NODE_OPACITY,
  type ServiceGraphFocusIds,
} from "./convertTraceData";

// zrender keeps states it does not own through hover and select, so the focus survives both.
const FADED_STATE = "sgFaded";
const RING_STATE = "sgRing";
const IMAGE_PREFIX = "image://";

// Id to data index, built once per drawn series data.
const indexes = new WeakMap<object, Map<string, number>>();
// The image a node symbol draws outside the ring state, once swapped from its option's symbol.
const normalImages = new WeakMap<object, string>();

interface SeriesNode {
  id?: string;
  name?: string;
  children?: SeriesNode[];
}

/** Labels the focus pass changed, so the next pass can put them back first. */
export interface FocusLabels {
  hidden: Set<any>;
  shown: Set<any>;
}

export const NO_FOCUS: ServiceGraphFocusIds = {
  selected: undefined,
  neighbourhood: new Set(),
  fades: false,
};

/** A node of a graph series, or of a tree series at any depth. */
export const findSeriesNode = (nodes: SeriesNode[], id: string): SeriesNode | undefined => {
  for (const node of nodes) {
    if (node.id === id) return node;
    const child = node.children ? findSeriesNode(node.children, id) : undefined;
    if (child) return child;
  }
  return undefined;
};

// Moves the drawn chart from `previous` to `next` focus, restyling only elements whose state changes.
// An unknown `previous` restyles every element; `ringImage` is the selected image of a raw item.
export const drawServiceGraphFocus = (
  chart: ECharts,
  previous: ServiceGraphFocusIds | undefined,
  next: ServiceGraphFocusIds,
  ringImage: (item: any) => string,
): void => {
  const index = seriesIndex(chart);
  if (!index) return;
  const { data } = index;
  const changed = new Set<number>();
  const add = (id: string | undefined) => {
    const i = id === undefined ? undefined : index.byId.get(id);
    if (i !== undefined) changed.add(i);
  };
  add(previous?.selected);
  add(next.selected);
  const allFade = !previous || previous.fades !== next.fades;
  if (allFade) for (let i = 0; i < data.count(); i++) changed.add(i);
  else if (next.fades) {
    for (const id of previous.neighbourhood) if (!next.neighbourhood.has(id)) add(id);
    for (const id of next.neighbourhood) if (!previous.neighbourhood.has(id)) add(id);
  }
  const faded = (i: number) => next.fades && !next.neighbourhood.has(idOf(data, i) ?? "");
  for (const i of changed) {
    const item = data.getRawDataItem(i);
    if (item?.isVirtualRoot) continue;
    const ring =
      next.selected !== undefined && item?.id === next.selected ? ringImage(item) : undefined;
    setNodeFocus(data.getItemGraphicEl(i), faded(i), ring);
  }
  if (index.tree) {
    // A tree edge belongs to its child and fades with either end.
    const edges = new Set<number>();
    for (const i of changed) {
      edges.add(i);
      for (const child of index.tree.getNodeByDataIndex(i)?.children ?? [])
        edges.add(child.dataIndex);
    }
    for (const i of edges) {
      const parent = index.tree.getNodeByDataIndex(i)?.parentNode;
      if (!parent || data.getRawDataItem(parent.dataIndex)?.isVirtualRoot) continue;
      setFaded(data.getItemGraphicEl(i)?.__edge, faded(i) || faded(parent.dataIndex));
    }
    return;
  }
  const edgeFaded = (edge: any) =>
    next.fades && edge.node1.id !== next.selected && edge.node2.id !== next.selected;
  const edgeData = index.seriesModel.getEdgeData?.();
  const graph = index.seriesModel.getGraph?.();
  if (!edgeData || !graph) return;
  const edges = allFade
    ? graph.edges
    : [previous?.selected, next.selected].flatMap((id) =>
        id === undefined ? [] : (graph.getNodeById(id)?.edges ?? []),
      );
  for (const edge of edges) {
    const line = edgeData.getItemGraphicEl(edge.dataIndex);
    line?.eachChild?.((part: any) => setFaded(part, edgeFaded(edge), FADED_EDGE_OPACITY));
  }
};

// Points node symbols at their current image, touching only the nodes whose image changed.
// `imageFor` gives a raw series item's image, with the selection ring when `selected`.
export const swapNodeImages = (
  chart: ECharts,
  selectedId: string | undefined,
  imageFor: (item: any, selected: boolean) => string,
): void => {
  const index = seriesIndex(chart);
  if (!index) return;
  const { data } = index;
  for (let i = 0; i < data.count(); i++) {
    const item = data.getRawDataItem(i);
    const path = symbolPathOf(data.getItemGraphicEl(i));
    if (!item?.nodeIcon || !path?.useStates) continue;
    const image = imageFor(item, false);
    const drawn = normalImages.get(path) ?? String(item.symbol ?? "").replace(IMAGE_PREFIX, "");
    if (image !== drawn) {
      normalImages.set(path, image);
      reapplyStates(path, () => path.setStyle("image", image));
    }
    const ring = path.states?.[RING_STATE];
    if (item.id !== selectedId || !ring) continue;
    const ringImage = imageFor(item, true);
    if (ring.style?.image !== ringImage)
      reapplyStates(path, () => (ring.style = { image: ringImage }));
  }
};

// Overlap hiding ranks labels by symbol area, so it can hide the focused nodes' labels.
// This shows the selected node's and its neighbours' labels and hides the others they collide with.
export const showFocusLabels = (
  chart: ECharts,
  focus: ServiceGraphFocusIds,
  labels: FocusLabels,
): void => {
  restoreFocusLabels(labels);
  const index = seriesIndex(chart);
  if (focus.selected === undefined || !index) return;
  const { data } = index;
  const ids = [focus.selected, ...[...focus.neighbourhood].filter((id) => id !== focus.selected)];
  const focused = new Set<number>();
  const areas: any[] = [];
  for (const id of ids) {
    const i = index.byId.get(id);
    const label = i === undefined ? undefined : labelOf(data.getItemGraphicEl(i));
    if (i === undefined || !label) continue;
    focused.add(i);
    const wasHidden = label.ignore;
    if (wasHidden) label.attr("ignore", false);
    const area = drawnRect(label);
    // Text over the selected name leaves neither readable, so the selected name wins.
    if (id !== focus.selected && areas[0]?.intersect(area)) {
      if (wasHidden) label.attr("ignore", true);
      else hideLabel(label, labels);
      continue;
    }
    if (wasHidden) labels.shown.add(label);
    areas.push(area);
  }
  if (!areas.length) return;
  data.eachItemGraphicEl((el: any, i: number) => {
    const other = labelOf(el);
    if (focused.has(i) || !other || other.ignore) return;
    const rect = drawnRect(other);
    if (areas.some((area) => area.intersect(rect))) hideLabel(other, labels);
  });
};

/** Undoes the last focus label pass, so a relayout or the next pass starts from the chart's own. */
export const restoreFocusLabels = (labels: FocusLabels): void => {
  for (const label of labels.hidden) label.attr("ignore", false);
  for (const label of labels.shown) label.attr("ignore", true);
  labels.hidden.clear();
  labels.shown.clear();
};

const seriesIndex = (chart: ECharts) => {
  const seriesModel = (chart as any).getModel?.()?.getSeriesByIndex(0);
  const data = seriesModel?.getData();
  if (!data) return undefined;
  let byId = indexes.get(data);
  if (!byId) {
    byId = new Map();
    for (let i = 0; i < data.count(); i++) {
      const id = idOf(data, i);
      if (id !== undefined) byId.set(id, i);
    }
    indexes.set(data, byId);
  }
  return { seriesModel, data, byId, tree: data.tree };
};

const idOf = (data: any, i: number): string | undefined => data.getRawDataItem(i)?.id;

// Graph and tree nodes are Symbol groups whose inner path hosts the label.
const symbolPathOf = (el: any) => el?.getSymbolPath?.() ?? el;

const labelOf = (el: any) => symbolPathOf(el)?.getTextContent?.();

const setNodeFocus = (el: any, faded: boolean, ring: string | undefined) => {
  const path = symbolPathOf(el);
  if (!path?.useStates) return;
  const label = path.getTextContent?.();
  if (faded) {
    path.ensureState(FADED_STATE).style = { opacity: FADED_NODE_OPACITY };
    if (label) label.ensureState(FADED_STATE).style = { opacity: FADED_NODE_OPACITY };
  }
  if (ring) {
    path.ensureState(RING_STATE).style = { image: ring };
    // The ring owns the bold name, so clicking an edge, which moves ECharts' selection, keeps it.
    if (label) label.ensureState(RING_STATE).style = boldName(label.style);
  }
  useFocusStates(path, [...(ring ? [RING_STATE] : []), ...(faded ? [FADED_STATE] : [])]);
};

// A state style replaces the whole rich map, so a two-line label restates both lines.
const boldName = (style: any) =>
  style?.rich?.name
    ? { rich: { ...style.rich, name: { ...style.rich.name, fontWeight: "bold" } } }
    : { fontWeight: "bold" };

const setFaded = (el: any, faded: boolean, opacity = FADED_EDGE_OPACITY) => {
  if (!el?.useStates) return;
  if (faded) el.ensureState(FADED_STATE).style = { opacity };
  useFocusStates(el, faded ? [FADED_STATE] : []);
};

// Focus states go first, so ECharts' hover and select states still win over them.
const useFocusStates = (el: any, focus: string[]) => {
  const others = (el.currentStates ?? []).filter(
    (state: string) => state !== FADED_STATE && state !== RING_STATE,
  );
  el.useStates([...focus, ...others], true);
};

// zrender saves an element's normal style when a state applies, so a change to it is made with no state on.
const reapplyStates = (el: any, change: () => void) => {
  const states = [...(el.currentStates ?? [])];
  if (states.length) el.clearStates(true);
  change();
  if (states.length) el.useStates(states, true);
};

// Like ECharts' own overlap hiding, a hidden label still shows on hover.
const hideLabel = (label: any, labels: FocusLabels) => {
  const emphasis = label.ensureState("emphasis");
  emphasis.ignore ??= false;
  label.attr("ignore", true);
  labels.hidden.add(label);
};

const drawnRect = (label: any) => {
  const rect = label.getBoundingRect().clone();
  rect.applyTransform(label.getComputedTransform());
  return rect;
};
