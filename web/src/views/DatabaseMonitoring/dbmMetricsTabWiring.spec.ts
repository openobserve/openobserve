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

/**
 * The Metrics tab's wiring, pinned structurally.
 *
 * The tab is reachable through five files that know nothing of each other —
 * the route table, the shell's keep-alive list, the tab strip, the nav rail
 * and the page itself — and dropping any ONE of them fails silently: the page
 * still compiles, the others still render, and only a user notices the tab
 * refetching on every return or the rail unlighting. Source-read like its
 * siblings (see dbmEventTabScope.spec.ts) because mounting these views needs a
 * router, a store and a dozen O2 children, and a harness that heavy fails for
 * unrelated reasons and gets deleted.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(here, rel), "utf8");

const page = read("MetricsPage.vue");
const shell = read("DbmShell.vue");
const router = read("../../composables/shared/router.ts");
const tabs = read("../../components/dbm/DbmSectionTabs.vue");
const nav = read("../../lib/core/Navbar/navGroups.ts");
const panel = read("../../components/dbm/DbmMetricPanel.vue");

describe("dbm metrics tab wiring", () => {
  it("registers the route with keep-alive under the DBM shell", () => {
    expect(router).toMatch(/name:\s*"dbmMetrics"/);
    const block = router.slice(router.indexOf('name: "dbmMetrics"'));
    expect(block.slice(0, 200)).toMatch(/keepAlive:\s*true/);
  });

  it("names the page so the shell's keep-alive include matches it", () => {
    expect(page).toContain('defineOptions({ name: "DbmMetricsPage" })');
    expect(shell).toContain('"DbmMetricsPage"');
  });

  it("fans the badge counts out on the metrics route too", () => {
    expect(shell).toMatch(/DBM_TAB_STRIP_ROUTES = new Set\(\[[^\]]*"dbmMetrics"/s);
  });

  it("adds the tab to the strip and maps the route back to it", () => {
    expect(tabs).toMatch(/dbmMetrics:\s*"metrics"/);
    expect(tabs).toMatch(/key:\s*"metrics"/);
    // Scope must carry across tabs like every sibling.
    expect(tabs).toMatch(/name:\s*"dbmMetrics",\s*query:\s*carriedQuery\.value/);
  });

  it("keeps the nav rail lit while standing on the metrics tab", () => {
    expect(nav).toMatch(/activeOnRoutes:\s*\[[^\]]*"dbmMetrics"/s);
  });

  it("renders a clearable control for every dimension the panels scope by", () => {
    // The applied-but-invisible rule (dbmEventTabScope.spec.ts): scope that
    // narrows the charts must be visible and clearable on the same page.
    expect(page).toContain("<DbmFilterBar");
    expect(page).toContain(':filters="displayFilters"');
    expect(page).toContain("useDbmScopeFilters");
  });

  it("sends the engine the Engine select shows, not a stale system", () => {
    expect(page).toMatch(/system:\s*lockedEngine\.value \?\? scopeParams\.value\.system/);
  });

  it("hands the dashboards engine microseconds, not milliseconds", () => {
    // `new Date(µs)` round-trips the microsecond count through .getTime();
    // dividing by 1000 renders a 1970 window. See LLMSchemaPanel.
    expect(page).toContain("new Date(current.value.startTime)");
    expect(page).not.toContain("startTime / 1000");
    expect(panel).toContain("new Date(props.startTime)");
  });

  it("remounts every chart when the scope or window moves", () => {
    // The dashboards engine fetches on mount, so the key must carry both.
    expect(page).toMatch(/:key="`\$\{entry\.key\}::\$\{chartEpoch\}`"/);
    expect(page).toMatch(/current\.value\.startTime,\s*current\.value\.endTime/s);
  });

  it("jumps sections INSTANTLY — a smooth scroll would detonate every lazy panel passed", () => {
    expect(page).toContain('behavior: "auto"');
    // scrollIntoView also scrolls the app's own ancestors, shifting the whole shell.
    expect(page).not.toContain("scrollIntoView(");
    expect(page).not.toContain('"smooth"');
    expect(page).toContain("DbmMetricsRail");
  });

  it("defers the dashboards engine off the DBM shell's initial chunk", () => {
    expect(panel).toMatch(
      /defineAsyncComponent\(\s*\(\) => import\("@\/components\/dashboards\/PanelSchemaRenderer\.vue"\)/,
    );
  });

  it("turns a missing server-vantage stream into a pointer to the setup card", () => {
    expect(page).toContain("loadNotCollecting.value = panelErrorIsStreamMissing(event)");
    expect(page).toMatch(/v-else-if="loadNotCollecting"/);
    expect(page).toMatch(/@action="openSetup"/);
    expect(page).toMatch(/router\s*\.push\(\{ name: DBM_SETUP_ROUTE/);
  });

  it("sends every catalog panel's missing-stream state to the same setup card", () => {
    expect(panel).toContain("streamMissing.value = panelErrorIsStreamMissing(event)");
    expect(panel).toMatch(/v-else-if="streamMissing"/);
    expect(panel).toContain("@action=\"emit('setup')\"");
    const sites = page.match(/<DbmMetricPanel[\s\S]*?\/>/g) ?? [];
    expect(sites.length).toBeGreaterThan(0);
    for (const site of sites) expect(site).toContain('@setup="openSetup"');
  });

  it("reads the server stream's columns in every load, and from the server on Refresh", () => {
    expect(page).toMatch(
      /run\(\s*async \(token\) => \{[\s\S]*?void loadServerColumns\(org\.value\);/,
    );
    expect(page).toContain("onRefresh: refreshPage,");
    expect(page).toMatch(
      /const onRefresh = async \(\) => \{\s*await expireServerColumns\(org\.value\);\s*refreshPage\(\);\s*\};/,
    );
    // The Refresh button and the load-error Retry both reach the forcing handler.
    expect(page).toContain('@refresh="onRefresh()"');
    expect(page).toContain('@action="onRefresh"');
  });

  it("holds the load chart in a skeleton until the columns are read, then builds its SQL from them", () => {
    const chart = page.slice(
      page.indexOf('data-test="dbm-metrics-load-chart"'),
      page.indexOf('v-if="loadNoAccess"'),
    );
    expect(chart).toMatch(/<PanelSchemaRenderer\s+v-if="serverColumnsRead"/);
    expect(chart).toContain("<OSkeleton v-else ");
    expect(page).toMatch(/loadBreakdown\.value,\s*serverColumns\.value,\s*\),\s*\);/);
  });

  it("gates only the catalog charts on the server stream, by its columns", () => {
    expect(page).toContain('pending: !serverColumnsRead.value && def.source !== "promql",');
    expect(page).toContain("missingField: dbmSectionMissingColumn(def, serverColumns.value),");
    const sites = page.match(/<DbmMetricPanel[\s\S]*?\/>/g) ?? [];
    const gated = sites.filter((site) => site.includes(':pending="p.pending"'));
    expect(gated).toHaveLength(1);
    expect(gated[0]).toContain("catalogPanelsBySection");
    expect(gated[0]).toContain(':missing-field="p.missingField"');
  });

  it("titles the SQL Server and MongoDB groups and gates the catalog by the scoped engine", () => {
    expect(page).toContain('t("dbm.metrics.sections.mssql")');
    expect(page).toContain('t("dbm.metrics.sections.mongodb")');
    expect(page).toMatch(/availableDbmSections\([^)]*scope\.value\.system\)/);
  });

  it("names the scoped engine's missing stream prefix in the not-collecting state", () => {
    expect(page).toContain("dbmMetricPrefixOf(scope.value.system)");
    expect(page).toContain('"dbm.metrics.notCollecting.checks.receivers.noEngine"');
  });

  it("offers every engine the metric streams prove, not only the fleet's", () => {
    expect(page).toMatch(/options: \(\) => \(\{ system: metricEngines\.value/);
    expect(page).toContain("dbmMetricSystemOf(s.name)");
  });
});
