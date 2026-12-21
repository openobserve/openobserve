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

// Public dashboards (#14789): an author publishes and manages links in the drawer; an anonymous viewer opens them.
const { test, expect, navigateToBase } = require("../utils/enhanced-baseFixtures.js");
import PageManager from "../../pages/page-manager.js";
import { deleteDashboard } from "./utils/dashCreation.js";
const pl = require("./utils/publicLinkFixtures.js");
const testLogger = require("../utils/test-logger.js");

const { PANEL_ID, SECOND_TAB, unique } = pl;
const FAR_TIMEZONE = "Pacific/Kiritimati";

test.describe.configure({ mode: "parallel" });

test.describe("Public dashboards - publish, manage and view links", { tag: ["@dashboards", "@publicDashboards", "@P1"] }, () => {
  let pm;

  test.beforeAll(async () => {
    await pl.ingestServiceRows();
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test.afterEach(async ({}, testInfo) => {
    await pm.publicDashboardViewer.closeAnonymous();
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  test.afterAll(async () => {
    await pl.cleanupPublicLinkDashboards();
  });

  test("PL-01 a link created in the drawer opens for an anonymous viewer, who can switch between its ranges", async ({ browser }) => {
    const title = unique("e2e_pl_create");
    const name = unique("e2e_pl_link");
    const dashboardId = await pl.createServicesDashboard(title);

    await pm.dashboardPublicLinks.openDrawerOn(pl.dashboardUrl(dashboardId), PANEL_ID);
    await pm.dashboardPublicLinks.waitForForm();
    await pm.dashboardPublicLinks.fillName(name);
    await pm.dashboardPublicLinks.addRange();
    await pm.dashboardPublicLinks.submit();
    const url = await pm.dashboardPublicLinks.createdLinkUrl();
    await pm.dashboardPublicLinks.expectCreatedStatus("Never viewed");

    await pm.publicDashboardViewer.openAsAnonymous(browser, url);
    await pm.publicDashboardViewer.expectDashboard(title);
    await pm.publicDashboardViewer.expectRange("Past 1 hour");
    await pm.publicDashboardViewer.expectPanelText(PANEL_ID, "checkout");
    await pm.publicDashboardViewer.expectRangesOffered(["r3600", "r86400", "r604800"]);
    await pm.publicDashboardViewer.pickRange("r604800");
    await pm.publicDashboardViewer.expectRange("Past 1 week");
    await pm.publicDashboardViewer.expectRangeInUrl("r604800");
    await pm.publicDashboardViewer.expectPanelText(PANEL_ID, "checkout");

    await pm.dashboardPublicLinks.backToList();
    const linkId = await pl.linkIdByName(name);
    expect(linkId, `link ${name} must be listed`).toBeTruthy();
    // Views are counted in memory and written once a minute, so Live can lag the first view by that long.
    await pm.dashboardPublicLinks.expectStatus(linkId, "Live", { timeout: 90000 });
  });

  test("PL-02 a link freezes the author's variable selection, and the viewer sees it read-only", async ({ browser }) => {
    const title = unique("e2e_pl_vars");
    const dashboardId = await pl.createServicesDashboard(title, {
      variables: [pl.customVariable("svc", ["checkout", "payments"])],
      where: "WHERE service_name = '$svc'",
    });

    await pm.dashboardPublicLinks.openDrawerOn(pl.dashboardUrl(dashboardId, "&var-svc=payments"), PANEL_ID);
    await pm.dashboardPublicLinks.expectDashboardPanelText(PANEL_ID, "payments");
    await pm.dashboardPublicLinks.waitForForm();
    await pm.dashboardPublicLinks.fillName(unique("e2e_pl_vars"));
    await pm.dashboardPublicLinks.submit();
    const url = await pm.dashboardPublicLinks.createdLinkUrl();

    await pm.publicDashboardViewer.openAsAnonymous(browser, url);
    await pm.publicDashboardViewer.expectDashboard(title);
    await pm.publicDashboardViewer.expectFrozenVariable("svc", "payments");
    await pm.publicDashboardViewer.expectPanelText(PANEL_ID, "payments");
    await pm.publicDashboardViewer.expectPanelWithout(PANEL_ID, "checkout");
  });

  test("PL-03 pausing a link turns the public page off, and resuming brings it back", async ({ browser }) => {
    const title = unique("e2e_pl_pause");
    const dashboardId = await pl.createServicesDashboard(title);
    const link = await pl.createPublicLink(dashboardId, unique("e2e_pl_pause"));

    await pm.publicDashboardViewer.openAsAnonymous(browser, pl.viewerPath(link.slug));
    await pm.publicDashboardViewer.expectDashboard(title);

    await pm.dashboardPublicLinks.openDrawerOn(pl.dashboardUrl(dashboardId), PANEL_ID);
    await pm.dashboardPublicLinks.waitForList();
    await pm.dashboardPublicLinks.pause(link.id);
    await pm.dashboardPublicLinks.expectStatus(link.id, "Paused");
    await pm.publicDashboardViewer.reload();
    await pm.publicDashboardViewer.expectMessage("unavailable");

    await pm.dashboardPublicLinks.resume(link.id);
    await pm.publicDashboardViewer.reload();
    await pm.publicDashboardViewer.expectDashboard(title);
    await pm.publicDashboardViewer.expectPanelText(PANEL_ID, "checkout");
  });

  test("PL-04 the row menu queues a refresh, and revoking deletes the link so its address stops working", async ({ browser }) => {
    const title = unique("e2e_pl_revoke");
    const dashboardId = await pl.createServicesDashboard(title);
    const link = await pl.createPublicLink(dashboardId, unique("e2e_pl_revoke"));

    await pm.publicDashboardViewer.openAsAnonymous(browser, pl.viewerPath(link.slug));
    await pm.publicDashboardViewer.expectDashboard(title);

    await pm.dashboardPublicLinks.openDrawerOn(pl.dashboardUrl(dashboardId), PANEL_ID);
    await pm.dashboardPublicLinks.waitForList();
    await pm.dashboardPublicLinks.refreshOnNextView(link.id);
    await pm.dashboardPublicLinks.revoke(link.id);
    await pm.dashboardPublicLinks.expectRowGone(link.id);
    await expect.poll(() => pl.linkStatus(link.id), { timeout: 30000 }).toBeNull();

    await pm.publicDashboardViewer.reload();
    await pm.publicDashboardViewer.expectMessage("notAvailable");
  });

  test("PL-05 editing a link renames it and changes its ranges, and the viewer opens on the new default at the same address", async ({ browser }) => {
    const title = unique("e2e_pl_edit");
    const dashboardId = await pl.createServicesDashboard(title);
    const link = await pl.createPublicLink(dashboardId, unique("e2e_pl_edit"));
    const renamed = unique("e2e_pl_edited");

    await pm.dashboardPublicLinks.openDrawerOn(pl.dashboardUrl(dashboardId), PANEL_ID);
    await pm.dashboardPublicLinks.waitForList();
    await pm.dashboardPublicLinks.edit(link.id);
    await pm.dashboardPublicLinks.expectName(link.name);
    await pm.dashboardPublicLinks.fillName(renamed);
    await pm.dashboardPublicLinks.addRange();
    await pm.dashboardPublicLinks.chooseDefaultRange("r86400");
    await pm.dashboardPublicLinks.submit();
    await pm.dashboardPublicLinks.expectToast("Link settings saved");
    await pm.dashboardPublicLinks.waitForList();
    await pm.dashboardPublicLinks.expectListed(renamed);

    await pm.publicDashboardViewer.openAsAnonymous(browser, pl.viewerPath(link.slug));
    await pm.publicDashboardViewer.expectDashboard(title);
    await pm.publicDashboardViewer.expectRange("Past 1 day");
    await pm.publicDashboardViewer.expectRangesOffered(["r3600", "r86400"]);
  });

  test("PL-06 an expired link tells the viewer it has expired", async ({ browser }) => {
    const dashboardId = await pl.createServicesDashboard(unique("e2e_pl_expired"));
    const link = await pl.createPublicLink(dashboardId, unique("e2e_pl_expired"), { expiresAt: (Date.now() + 15000) * 1000 });
    await expect.poll(() => pl.linkStatus(link.id), { timeout: 60000, intervals: [2000] }).toBe("expired");

    await pm.publicDashboardViewer.openAsAnonymous(browser, pl.viewerPath(link.slug));
    await pm.publicDashboardViewer.expectMessage("expired");
  });

  test("PL-07 the org-wide list finds a link by name, shows its dashboard, and edits it in place", async () => {
    const titleA = unique("e2e_pl_org_dash_a");
    const linkA = await pl.createPublicLink(await pl.createServicesDashboard(titleA), unique("e2e_pl_org_a"));
    const linkB = await pl.createPublicLink(await pl.createServicesDashboard(unique("e2e_pl_org_dash_b")), unique("e2e_pl_org_b"));
    const renamed = unique("e2e_pl_org_a_renamed");

    await pm.dashboardPublicLinksList.goto();
    await pm.dashboardPublicLinksList.expectListed(linkA.id, linkA.name);
    await pm.dashboardPublicLinksList.expectListed(linkB.id, linkB.name);
    await pm.dashboardPublicLinksList.searchFor(linkA.name);
    await pm.dashboardPublicLinksList.expectNotListed(linkB.id);
    await pm.dashboardPublicLinksList.expectDashboard(linkA.id, titleA);

    await pm.dashboardPublicLinksList.edit(linkA.id);
    await pm.dashboardPublicLinks.waitForForm();
    await pm.dashboardPublicLinks.expectName(linkA.name);
    await pm.dashboardPublicLinks.fillName(renamed);
    await pm.dashboardPublicLinks.submit();
    await pm.dashboardPublicLinks.expectToast("Link settings saved");
    await pm.dashboardPublicLinks.expectClosed();
    await pm.dashboardPublicLinksList.searchFor(renamed);
    await pm.dashboardPublicLinksList.expectListed(linkA.id, renamed);
  });

  test("PL-08 the org-wide list pauses, resumes, opens the dashboard of, and revokes a link", async ({ browser }) => {
    const dashboardId = await pl.createServicesDashboard(unique("e2e_pl_org_actions"));
    const link = await pl.createPublicLink(dashboardId, unique("e2e_pl_org_actions"));

    await pm.dashboardPublicLinksList.goto();
    await pm.dashboardPublicLinksList.searchFor(link.name);
    await pm.dashboardPublicLinksList.expectListed(link.id, link.name);
    await pm.dashboardPublicLinksList.pause(link.id);
    await pm.dashboardPublicLinksList.expectStatus(link.id, "Paused");
    await pm.dashboardPublicLinksList.resume(link.id);
    await pm.dashboardPublicLinksList.expectStatus(link.id, "Never viewed");

    await pm.dashboardPublicLinksList.openDashboard(link.id, dashboardId);
    await pm.dashboardPublicLinksList.goto();
    await pm.dashboardPublicLinksList.searchFor(link.name);
    await pm.dashboardPublicLinksList.expectListed(link.id, link.name);
    await pm.dashboardPublicLinksList.revoke(link.id);
    await pm.dashboardPublicLinksList.expectNotListed(link.id);

    await pm.publicDashboardViewer.openAsAnonymous(browser, pl.viewerPath(link.slug));
    await pm.publicDashboardViewer.expectMessage("notAvailable");
  });

  test("PL-09 the form needs a name, caps ranges at ten, and asks before discarding unsaved changes", async () => {
    const dashboardId = await pl.createServicesDashboard(unique("e2e_pl_form"));

    await pm.dashboardPublicLinks.openDrawerOn(pl.dashboardUrl(dashboardId), PANEL_ID);
    await pm.dashboardPublicLinks.waitForForm();
    await pm.dashboardPublicLinks.submit();
    await pm.dashboardPublicLinks.expectNameRequired();

    await pm.dashboardPublicLinks.fillName(unique("e2e_pl_form"));
    await pm.dashboardPublicLinks.addRangesUntilCapped();
    await pm.dashboardPublicLinks.expectRangeCount(10);
    await pm.dashboardPublicLinks.expectAddRangeHidden();

    await pm.dashboardPublicLinks.cancelForm();
    await pm.dashboardPublicLinks.expectUnsavedChangesPrompt();
    await pm.dashboardPublicLinks.keepEditing();
    await pm.dashboardPublicLinks.expectRangeCount(10);

    await pm.dashboardPublicLinks.cancelForm();
    await pm.dashboardPublicLinks.expectUnsavedChangesPrompt();
    await pm.dashboardPublicLinks.discardChanges();
    await pm.dashboardPublicLinks.expectClosed();
    expect(await pl.dashboardLinkCount(dashboardId), "a discarded form must create no link").toBe(0);
  });

  test("PL-10 a dashboard at its link limit refuses another link with the reason", async () => {
    const dashboardId = await pl.createServicesDashboard(unique("e2e_pl_cap"));
    const made = await pl.fillDashboardWithLinks(dashboardId, unique("e2e_pl_cap"));
    expect(made, "the dashboard must accept links before its limit").toBeGreaterThan(0);

    await pm.dashboardPublicLinks.openDrawerOn(pl.dashboardUrl(dashboardId), PANEL_ID);
    await pm.dashboardPublicLinks.waitForList();
    await pm.dashboardPublicLinks.startNewLink();
    await pm.dashboardPublicLinks.fillName(unique("e2e_pl_cap_over"));
    await pm.dashboardPublicLinks.submit();
    await pm.dashboardPublicLinks.expectRefused(/reached its limit of \d+ public links/);
    expect(await pl.dashboardLinkCount(dashboardId)).toBe(made);
  });

  test("PL-11 the viewer switches tabs, and a reload reopens the tab it was on", async ({ browser }) => {
    const title = unique("e2e_pl_tabs");
    const dashboardId = await pl.createTwoTabDashboard(title);
    const link = await pl.createPublicLink(dashboardId, unique("e2e_pl_tabs"));

    await pm.publicDashboardViewer.openAsAnonymous(browser, pl.viewerPath(link.slug));
    await pm.publicDashboardViewer.expectDashboard(title);
    await pm.publicDashboardViewer.expectPanelText(PANEL_ID, "checkout");

    await pm.publicDashboardViewer.openTab(SECOND_TAB.tabId);
    await pm.publicDashboardViewer.expectTabInUrl(SECOND_TAB.tabId);
    await pm.publicDashboardViewer.expectPanelText(SECOND_TAB.panelId, "payments");
    await pm.publicDashboardViewer.expectPanelWithout(SECOND_TAB.panelId, "checkout");

    await pm.publicDashboardViewer.reload();
    await pm.publicDashboardViewer.expectPanelText(SECOND_TAB.panelId, "payments");
    await pm.publicDashboardViewer.expectPanelHidden(PANEL_ID);
  });

  test("PL-12 an absolute range shows its fixed window with no refresh countdown, in the viewer's chosen timezone", async ({ browser }) => {
    const title = unique("e2e_pl_absolute");
    const dashboardId = await pl.createServicesDashboard(title);
    const link = await pl.createPublicLink(dashboardId, unique("e2e_pl_absolute"), { ranges: [pl.lastHourAbsoluteRange()] });

    await pm.publicDashboardViewer.openAsAnonymous(browser, pl.viewerPath(link.slug));
    await pm.publicDashboardViewer.expectDashboard(title);
    await pm.publicDashboardViewer.expectPanelText(PANEL_ID, "checkout");
    await pm.publicDashboardViewer.expectNoRefreshCountdown();

    const browserZoneWindow = await pm.publicDashboardViewer.windowText();
    await pm.publicDashboardViewer.chooseTimezone(FAR_TIMEZONE);
    await pm.publicDashboardViewer.expectWindowNotText(browserZoneWindow);
    const farZoneWindow = await pm.publicDashboardViewer.windowText();

    await pm.publicDashboardViewer.reload();
    await pm.publicDashboardViewer.expectWindowText(farZoneWindow);
    await pm.publicDashboardViewer.expectTimezone(FAR_TIMEZONE);
  });

  test("PL-13 deleting the dashboard takes its links down with it", async ({ page, browser }) => {
    const title = unique("e2e_pl_deleted");
    const dashboardId = await pl.createServicesDashboard(title);
    const link = await pl.createPublicLink(dashboardId, unique("e2e_pl_deleted"));

    await pm.publicDashboardViewer.openAsAnonymous(browser, pl.viewerPath(link.slug));
    await pm.publicDashboardViewer.expectDashboard(title);

    await pm.dashboardPublicLinks.openDashboard(pl.dashboardUrl(dashboardId), PANEL_ID);
    await pm.dashboardCreate.backToDashboardList();
    await deleteDashboard(page, title);
    await expect.poll(() => pl.linkStatus(link.id), { timeout: 30000 }).toBeNull();

    await pm.publicDashboardViewer.reload();
    await pm.publicDashboardViewer.expectMessage("notAvailable");
    await pm.dashboardPublicLinksList.goto();
    await pm.dashboardPublicLinksList.searchFor(link.name);
    await pm.dashboardPublicLinksList.expectNotListed(link.id);
  });
});
