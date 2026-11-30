import { describe, expect, it } from "vitest";
import { placeMarkerLabels } from "./incidentChartMarkers";

const layout = { start: 0, end: 100, left: 36, right: 260, gap: 4, measure: () => 100 };

describe("incident chart marker labels", () => {
  it("stacks equal and nearby timestamps when their label extents overlap", () => {
    const labels = placeMarkerLabels(
      [
        { at: 98, label: "recorded 02:13", side: "right" },
        { at: 98, label: "observed 02:13", side: "right" },
        { at: 82, label: "errors began 02:07", side: "left" },
      ],
      layout,
    );
    expect(labels.map(({ row, side }) => [row, side])).toEqual([
      [0, "left"],
      [1, "left"],
      [2, "left"],
    ]);
  });

  it("reuses a row for separate intervals and keeps edge labels inside the plot width", () => {
    const labels = placeMarkerLabels(
      [
        { at: 0, label: "errors began", side: "left" },
        { at: 100, label: "recorded", side: "right" },
      ],
      layout,
    );
    expect(labels.map(({ row, side, width }) => [row, side, width])).toEqual([
      [0, "right", 100],
      [0, "left", 100],
    ]);
  });
});
