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

// Panels and variable for the custom chart context spec (openobserve#15825).
const { STREAM, NAMESPACE_FIELD } = require('./dashboard-auto-run-fixtures.js');
const { queryValuesVariable } = require('./query-variable-fixtures.js');

const VARIABLE = 'ns';

// The chart draws on a canvas, so the code reports what it was given through the option's title text.
const CONTEXT_PROBE_CODE = `
var before = JSON.stringify(context);
try { context.theme = 'changed'; } catch (e) {}
try { context.variables.${VARIABLE} = 'changed'; } catch (e) {}
try { context.timeRange.start = 0; } catch (e) {}
var rows = data[0] || [];
option = {
  title: { text: JSON.stringify({ before: JSON.parse(before), after: context }) },
  xAxis: { type: 'category', data: rows.map(function (row, i) { return String(i); }) },
  yAxis: { type: 'value' },
  series: [{ type: 'bar', data: rows.map(function (row) { return Object.values(row)[0]; }) }],
};`;

const OWN_BACKGROUND = '#123456';
const OWN_BACKGROUND_CODE = `${CONTEXT_PROBE_CODE}
option.backgroundColor = '${OWN_BACKGROUND}';`;

// The "<key>_cnt" alias maps a captured request back to its panel, as in namespaceTablePanel.
function customChartPanel(id, key, { code = CONTEXT_PROBE_CODE, layout } = {}) {
  return {
    id,
    type: 'custom_chart',
    title: id,
    description: '',
    queryType: 'sql',
    customChartContent: code,
    config: { show_legends: true, legends_position: null },
    queries: [{
      query: `SELECT count(*) as "${key}_cnt" FROM "${STREAM}" WHERE ${NAMESPACE_FIELD} = '$${VARIABLE}'`,
      vrlFunctionQuery: '',
      customQuery: true,
      fields: {
        stream: STREAM,
        stream_type: 'logs',
        x: [],
        y: [],
        z: [],
        filter: { filterType: 'group', logicalOperator: 'AND', conditions: [] },
      },
      config: { promql_legend: '' },
    }],
    layout,
  };
}

/** One of three equal panels on the first row, so every panel is on screen and queries at load. */
function rowLayout(index) {
  return { x: index * 64, y: 0, w: 64, h: 12, i: index + 1 };
}

/** A namespace variable that opens on All. */
function namespaceVariable() {
  return queryValuesVariable(
    VARIABLE,
    { stream_type: 'logs', stream: STREAM, field: NAMESPACE_FIELD, max_record_size: null, filter: [] },
    { scope: 'global', selectAllValueForMultiSelect: 'all' },
  );
}

module.exports = {
  VARIABLE,
  OWN_BACKGROUND,
  OWN_BACKGROUND_CODE,
  customChartPanel,
  rowLayout,
  namespaceVariable,
};
