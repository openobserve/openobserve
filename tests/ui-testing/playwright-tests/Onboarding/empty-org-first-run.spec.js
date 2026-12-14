// An org with no streams disables Logs Run query with its reason, and empty Alerts shows the Template, Destination, Alert setup steps (PR #17776).

const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const {
  EmptyPagesPage,
} = require("../../pages/generalPages/emptyPagesPage.js");
const { isCloudEnvironment } = require("../utils/cloud-auth.js");

const NO_DATA_REASON = "Send data to create a stream first";

test.describe(
  "Empty org first run (PR #17776)",
  { tag: ["@onboarding", "@P3"] },
  () => {
    let orgId;

    test.beforeAll(async ({ browser }) => {
      const page = await browser.newPage();
      try {
        const { orgId: id, created } = await new EmptyPagesPage(
          page,
        ).findOrCreateEmptyOrg("e2e_firstrun");
        // Cloud answers 400 "Only root user can create organization"; its orgs come from signup only.
        test.skip(
          isCloudEnvironment() && !id,
          "Cloud creates orgs only through signup",
        );
        expect(
          id,
          `Precondition: an empty org is available: ${created && created.status()}`,
        ).toBeTruthy();
        orgId = id;
      } finally {
        await page.close();
      }
    });

    test("Logs disables Run query once the org is known to have no streams, and says why", async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      const empty = new EmptyPagesPage(page);
      await empty.open("logs", orgId);

      await expect(empty.logsRunQueryBtn).toHaveAttribute(
        "aria-disabled",
        "true",
        { timeout: 30000 },
      );
      await empty.logsRunQueryBtn.hover();
      await expect(
        empty.tooltip.filter({ hasText: NO_DATA_REASON }),
      ).toBeVisible({ timeout: 10000 });
    });

    test("the empty Alerts list shows the setup steps with a New destination button", async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      const empty = new EmptyPagesPage(page);
      await empty.open("alerts", orgId);

      await expect(empty.alertSetupSteps).toBeVisible({ timeout: 30000 });
      await expect(empty.alertSetupSteps).toContainText("Template");
      await expect(empty.alertSetupSteps).toContainText("Destination");
      await expect(empty.alertSetupSteps).toContainText("Alert");
      await expect(empty.alertSetupNewDestination).toBeVisible();
    });
  },
);
