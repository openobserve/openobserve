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

// Data and dashboards for the public dashboard specs (#14789).
const { expect } = require("@playwright/test");
const fx = require("../../utils/query-variable-fixtures.js");
const APICleanup = require("../../../pages/apiCleanup.js");
const { getAuthHeaders } = require("../../utils/cloud-auth.js");
const { ingestBase } = require("../../utils/ingest-url.js");
const { ingestWithRetry } = require("../../utils/ingest-retry.js");

const STREAM = "e2e_public_links";
const SERVICES = ["checkout", "payments", "cart"];
const PANEL_ID = "pl_services";
const SECOND_TAB = { tabId: "second", panelId: "pl_payments" };
const BASE = (process.env.INGESTION_URL || process.env.ZO_BASE_URL || "http://localhost:5080").replace(/\/$/, "");

const api = new APICleanup();
const dashboardIds = [];

const unique = (base) => `${base}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
const viewerPath = (slug) => `/web/public/dashboards/${slug}`;

async function serviceCount(end) {
  const res = await fetch(`${BASE}/api/${fx.ORG()}/_search?type=logs`, {
    method: "POST",
    headers: { ...getAuthHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ query: { sql: `SELECT approx_distinct(service_name) AS c FROM "${STREAM}"`, start_time: end - 600_000_000, end_time: end, size: 1 } }),
  });
  return res.ok ? (await res.json())?.hits?.[0]?.c ?? 0 : 0;
}

/** A public range ends on a whole minute, so rows stamped two minutes back fall inside every range at once. */
async function ingestServiceRows() {
  const at = (Date.now() - 120_000) * 1000;
  const rows = SERVICES.map((service_name, i) => ({ _timestamp: at - i * 1_000_000, service_name, message: `${service_name} ok` }));
  const res = await ingestWithRetry(() => fetch(`${ingestBase(BASE)}/api/${fx.ORG()}/${STREAM}/_json`, {
    method: "POST",
    headers: { ...getAuthHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify(rows),
  }), { label: `ingest ${STREAM}` });
  if (!res.ok) throw new Error(`ingest ${STREAM} -> ${res.status}: ${await res.text()}`);
  await expect.poll(() => serviceCount(Date.now() * 1000), { timeout: 60000, intervals: [1000] }).toBe(SERVICES.length);
}

/** A dashboard with one table panel counting rows per service, filtered by `where` when given. */
async function createServicesDashboard(title, { variables = [], where = "" } = {}) {
  const sql = `SELECT service_name, count(*) AS cnt FROM "${STREAM}" ${where} GROUP BY service_name`;
  const id = await fx.createDashboard(fx.dashboardBody(title, { variables, panels: [fx.logsTablePanel(PANEL_ID, sql, { stream: STREAM })] }));
  dashboardIds.push(id);
  return id;
}

/** Tab one counts every service; tab two counts only "payments", so each tab's data is told apart. */
async function createTwoTabDashboard(title) {
  const count = (where) => `SELECT service_name, count(*) AS cnt FROM "${STREAM}" ${where} GROUP BY service_name`;
  const body = fx.dashboardBody(title);
  body.tabs = [
    { tabId: "default", name: "Default", panels: [fx.logsTablePanel(PANEL_ID, count(""), { stream: STREAM })] },
    { tabId: SECOND_TAB.tabId, name: "Second", panels: [fx.logsTablePanel(SECOND_TAB.panelId, count("WHERE service_name = 'payments'"), { stream: STREAM })] },
  ];
  const id = await fx.createDashboard(body);
  dashboardIds.push(id);
  return id;
}

/** The hour before the current minute, in UTC microseconds; an absolute range may not end in the future. */
function lastHourAbsoluteRange() {
  const end = Math.floor(Date.now() / 60_000) * 60_000 * 1000;
  return { type: "absolute", start: end - 3_600_000_000, end };
}

/** Creates links until the server refuses one for the per-dashboard limit; returns how many it made. */
async function fillDashboardWithLinks(dashboardId, namePrefix) {
  for (let made = 0; made < 100; made++) {
    try {
      await api.createPublicLink(dashboardId, `${namePrefix}_${made}`);
    } catch (error) {
      if (/This dashboard has reached its limit of \d+ public links/.test(error.message)) return made;
      throw error;
    }
  }
  throw new Error("the per-dashboard public link limit was never reached");
}

async function dashboardLinkCount(dashboardId) {
  return (await api.listPublicLinksStrict()).filter((link) => link.dashboard_id === dashboardId).length;
}

function customVariable(name, values) {
  return fx.customVariable(name, values);
}

function dashboardUrl(dashboardId, extra = "") {
  return fx.dashboardUrl(dashboardId, extra);
}

function createPublicLink(dashboardId, name, options) {
  return api.createPublicLink(dashboardId, name, options);
}

async function linkIdByName(name) {
  return (await api.listPublicLinksStrict()).find((link) => link.name === name)?.id;
}

function linkStatus(linkId) {
  return api.publicLinkStatus(linkId);
}

/** Links go first, so none outlives the dashboard it was made on. */
async function cleanupPublicLinkDashboards() {
  while (dashboardIds.length) await api.deleteDashboardPublicLinks(dashboardIds.pop());
  await fx.deleteCreatedDashboards();
}

module.exports = {
  PANEL_ID,
  SECOND_TAB,
  unique,
  viewerPath,
  ingestServiceRows,
  createServicesDashboard,
  createTwoTabDashboard,
  lastHourAbsoluteRange,
  fillDashboardWithLinks,
  dashboardLinkCount,
  customVariable,
  dashboardUrl,
  createPublicLink,
  linkIdByName,
  linkStatus,
  cleanupPublicLinkDashboards,
};
