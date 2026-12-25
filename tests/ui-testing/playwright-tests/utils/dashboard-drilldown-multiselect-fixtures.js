// Seeds a source dashboard (table drilldown opening a new tab, multi-select variable) and its target dashboard for OSS#18523.
const { namespaceTablePanel, createDashboard } = require('./dashboard-auto-run-fixtures.js');
const { customVariable } = require('./query-variable-fixtures.js');

const HOSTS = ['web-1', 'web-2', 'web-3'];
const DRILLDOWN_NAME = 'Open target in new tab';

function newTabDrilldown(targetTitle) {
  return {
    name: DRILLDOWN_NAME,
    type: 'byDashboard',
    targetBlank: true,
    findBy: 'name',
    data: { url: '', folder: 'default', dashboard: targetTitle, tab: 'Default', passAllVariables: true, variables: [] },
  };
}

// The target declares the same variables so its selector can show what the new tab received.
function drilldownVariables() {
  return [
    customVariable('host', HOSTS, { multiSelect: true }),
    customVariable('region', ['eu', 'us']),
  ];
}

// customVariable preselects the first host, so tests pick the rest.
async function seedDrilldownDashboards(runId, targetTitle) {
  await createDashboard(targetTitle, { panels: [], variables: drilldownVariables() });
  const panel = namespaceTablePanel(`Panel_18523_${runId}`, 'k18523');
  panel.config.drilldown = [newTabDrilldown(targetTitle)];
  return createDashboard(`e2e_18523_source_${runId}`, { panels: [panel], variables: drilldownVariables() });
}

module.exports = { HOSTS, DRILLDOWN_NAME, seedDrilldownDashboards };
