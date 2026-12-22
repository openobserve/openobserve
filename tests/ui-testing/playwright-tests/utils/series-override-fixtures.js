// Copyright 2026 OpenObserve Inc.
/** Streams, override rules and panels for the Series Overrides regression spec (ENT #4159). */
const seed = require("./dashboard-panel-seed.js");

// Left-axis series stay two orders of magnitude under the right-axis ones, so a shared scale is obvious.
const PEAKS = {
  left_a: 30,
  left_b: 20,
  hid_c: 15,
  leg_d: 25,
  right_big: 700,
  right_big2: 500,
};
const SERIES = Object.keys(PEAKS);
const LEFT_PEAK = PEAKS.left_a;
const RIGHT_PEAK = PEAKS.right_big;
const ROW_COUNT = SERIES.length * 20;

/** Row `i` of `ROW_COUNT`: every series gets one point per minute and reaches its peak once. */
function seriesRow(i) {
  const svc = SERIES[Math.floor(i / 20) % SERIES.length];
  return { svc, val: PEAKS[svc] * (0.6 + (0.4 * (i % 20)) / 19) };
}

const rule = (matchBy, value, config) => ({
  field: { matchBy, value },
  config: Object.entries(config).map(([type, v]) => ({ type, value: v })),
});
const nameRule = (name, config) => rule("series", name, config);
const regexRule = (pattern, config) => rule("series_regex", pattern, config);

const RIGHT_AXIS_RULE = regexRule("^right", { y_axis: "right" });

function overridePanel(id, type, stream, config) {
  return seed.panel(
    id,
    `series overrides ${id}`,
    type,
    [seed.maxPerMinuteByQuery(stream, "logs", "val", "svc")],
    { config },
  );
}

/** Line panel with the `right_*` series on the right axis and `axisConfig` as the panel's Y bounds. */
function boundedAxisPanel(id, stream, axisConfig) {
  return overridePanel(id, "line", stream, {
    ...axisConfig,
    override_config: [RIGHT_AXIS_RULE],
  });
}

/** Area-stacked panel: one stack group on both axes, `hid_c` hidden from the chart, `leg_d` from the legend. */
function stackedHiddenPanel(id, stream) {
  return overridePanel(id, "area-stacked", stream, {
    override_config: [
      regexRule("^right", { stack_group: "grpA", y_axis: "right" }),
      nameRule("hid_c", { hide_from: { chart: true } }),
      nameRule("leg_d", { hide_from: { legend: true } }),
      nameRule("left_a", { stack_group: "grpA" }),
      nameRule("left_b", { stack_group: "grpA" }),
    ],
  });
}

/** Line panel whose query runs and matches no row. */
function emptyResultPanel(id, stream) {
  return seed.panel(id, `series overrides ${id}`, "line", [
    seed.customQuery(
      stream,
      "logs",
      `SELECT histogram(_timestamp, '1 minute') as "x_axis_1", max(val) as "y_axis_1", svc as "breakdown_1" FROM "${stream}" WHERE svc = 'no_such_series' GROUP BY x_axis_1, breakdown_1 ORDER BY x_axis_1 ASC`,
      { x: ["x_axis_1"], y: ["y_axis_1"], breakdown: ["breakdown_1"] },
    ),
  ]);
}

module.exports = {
  PEAKS,
  LEFT_PEAK,
  RIGHT_PEAK,
  ROW_COUNT,
  seriesRow,
  boundedAxisPanel,
  stackedHiddenPanel,
  emptyResultPanel,
};
