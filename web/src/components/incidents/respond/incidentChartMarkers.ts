import { canvasFont, getFontSans } from "@/utils/fonts";

interface ChartMarker {
  at: number;
  label: string;
  side: "left" | "right";
}

interface MarkerLayout {
  start: number;
  end: number;
  left: number;
  right: number;
  gap: number;
  measure: (label: string) => number;
}

export function placeMarkerLabels(markers: readonly ChartMarker[], layout: MarkerLayout) {
  const { start, end, left, right, gap, measure } = layout;
  const rows: { left: number; right: number }[][] = [];
  return markers.map((marker) => {
    const x = end > start ? left + ((marker.at - start) / (end - start)) * (right - left) : left;
    const room = { left: x - left, right: right - x };
    const other = marker.side === "left" ? "right" : "left";
    const textWidth = Math.ceil(measure(marker.label));
    const side =
      room[marker.side] >= textWidth + gap || room[marker.side] >= room[other]
        ? marker.side
        : other;
    const width = Math.max(0, Math.min(textWidth, room[side] - gap));
    const bounds =
      side === "left" ? { left: x - gap - width, right: x } : { left: x, right: x + gap + width };
    let row = rows.findIndex((items) =>
      items.every((item) => bounds.right + gap <= item.left || item.right + gap <= bounds.left),
    );
    if (row === -1) {
      row = rows.length;
      rows.push([]);
    }
    rows[row].push(bounds);
    return { ...marker, side, row, width };
  });
}

export function incidentChartMarkers(
  element: HTMLElement | null,
  width: number,
  grid: { top: number; left: number; right: number; bottom: number },
  time: { start: number; end: number },
  markers: readonly ChartMarker[],
) {
  // Packing and marker endpoints must use the same plot bounds.
  const plot = { ...grid, outerBoundsMode: "none" as const };
  if (!element || width <= grid.left + grid.right || !markers.length) {
    return { grid: plot, minHeight: undefined, lines: [] };
  }
  const style = getComputedStyle(element);
  const fontSize = Number.parseFloat(style.fontSize) || 12;
  const lineHeight = Math.ceil(Number.parseFloat(style.lineHeight) || fontSize * 1.25);
  const gap = Math.ceil(lineHeight / 4);
  const context = element.ownerDocument.createElement("canvas").getContext("2d");
  if (context) context.font = canvasFont(`${fontSize}px`);
  const placed = placeMarkerLabels(markers, {
    ...time,
    left: grid.left,
    right: width - grid.right,
    gap,
    measure: (label) => context?.measureText(label).width ?? label.length * fontSize,
  });
  const rows = Math.max(...placed.map(({ row }) => row)) + 1;
  const top = Math.max(grid.top, rows * lineHeight + gap);
  return {
    grid: { ...plot, top },
    minHeight: `${top + grid.bottom + 4 * lineHeight}px`,
    lines: placed.map(({ at, label, side, row, width }) => ({
      xAxis: at,
      label: {
        show: true,
        position: "end" as const,
        align: side === "left" ? ("right" as const) : ("left" as const),
        verticalAlign: "bottom" as const,
        distance: gap + row * lineHeight,
        padding: side === "left" ? [0, gap, 0, 0] : [0, 0, 0, gap],
        fontFamily: getFontSans(),
        fontSize,
        lineHeight,
        // ECharts truncates inside width minus padding; the extra pixel absorbs canvas rounding.
        width: width + gap + 1,
        overflow: "truncate" as const,
        formatter: label,
      },
    })),
  };
}
