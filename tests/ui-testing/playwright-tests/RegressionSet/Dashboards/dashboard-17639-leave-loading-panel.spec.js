// Leaving a dashboard while a panel loads keeps a non-root user signed in; OSS sends no query-manager cancel (#17639, PR #17643).

const { test, expect } = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const {
  createOrgUser,
  deleteOrgUser,
  loginAs,
} = require("../../utils/oncall-seed-ext.js");
const seed = require("../../utils/dashboard-panel-seed.js");

test.describe(
  "Leaving a dashboard while a panel query runs (#17639)",
  {
    tag: ["@bug-17639", "@P1", "@regression", "@dashboardRegression"],
  },
  () => {
    const run = seed.newRunId("e2e_cancel");
    const email = `${run}@o2-qa.com`;
    let dashboardId;
    let buildType;

    test.beforeAll(async ({ browser }) => {
      const setup = await browser.newPage();
      try {
        buildType = await seed.readBuildType();
        // Root is answered 404 for an unregistered route, so only a non-root user was signed out.
        await createOrgUser(setup, { email, role: "admin" });
      } finally {
        await setup.close();
      }
      dashboardId = await seed.createDashboard(`${run}_dash`, [
        seed.panel("p_loading", "loading panel", "bar", [
          seed.countPerMinuteQuery("e2e_automate", "logs"),
        ]),
      ]);
    });

    test.afterAll(async ({ browser }) => {
      const cleanup = await browser.newPage();
      try {
        await deleteOrgUser(cleanup, email);
      } finally {
        await cleanup.close();
      }
      await seed.cleanupDashboardAndStreams([dashboardId], []);
    });

    test("a non-root user who leaves a loading dashboard stays signed in", async ({
      browser,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      const { context, page } = await loginAs(browser, { email });
      try {
        const cancelPage = new PageManager(page).dashboardQueryCancel;
        const held = await cancelPage.holdPanelSearches();

        await cancelPage.openDashboard(seed.dashboardUrl(dashboardId));
        await expect
          .poll(() => held.arrived, {
            message: "the panel search is in flight",
            timeout: 30000,
          })
          .toBeGreaterThan(0);

        await cancelPage.leaveToLogs();
        await expect
          .poll(() => held.aborted, {
            message: "leaving aborts the running panel search",
            timeout: 30000,
          })
          .toBeGreaterThan(0);
        await cancelPage.expectStillSignedInOnLogs();

        testLogger.info("Query-manager cancels after leaving", {
          buildType,
          cancels: held.cancels.map((c) => ({
            method: c.method,
            status: c.status,
          })),
        });
        if (buildType === "opensource") {
          // The OSS server registers no query-manager route, so the UI must not call it.
          expect(held.cancels.map((c) => c.method)).toEqual([]);
        } else {
          await expect
            .poll(() => held.cancels.filter((c) => c.status !== null).length, {
              timeout: 30000,
            })
            .toBeGreaterThan(0);
          expect(
            held.cancels.map((c) => c.status).filter((s) => s >= 400),
          ).toEqual([]);
        }
        await cancelPage.expectStillSignedInOnLogs();
      } finally {
        await context.close();
      }
    });
  },
);
