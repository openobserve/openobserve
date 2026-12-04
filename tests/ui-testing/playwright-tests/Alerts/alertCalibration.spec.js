const {
  test,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const PageManager = require("../../pages/page-manager.js");

test.describe("Alert Calibration testcases", () => {
  test.describe.configure({ mode: "parallel" });
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    testLogger.info("Test setup completed");
  });

  test(
    "should show the upgrade screen for the alert calibration route on an OSS build",
    { tag: ["@alert-calibration", "@oss", "@P0", "@all"] },
    async () => {
      const buildType = await pm.alertCalibrationPage.detectBuildType();
      test.skip(buildType !== "opensource", `Runs only on an OSS backend (build: ${buildType})`);
      await pm.alertCalibrationPage.openRunsExpectingUpgradeScreen();
    },
  );
});
