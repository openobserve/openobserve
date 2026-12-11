const { test, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');

// #16805, reworked for #17233: on OSS the Enterprise-only nav rows and the AI button are absent, not locked.
// `sibling` is a row that stays on OSS in the same flyout.
const HIDDEN_ROWS = [
  { group: 'reliability', item: 'incidentList', sibling: 'alertList' },
  { group: 'reliability', item: 'onCallTeams', sibling: 'alertList' },
  { group: 'traces', item: 'traces-service-graph', sibling: 'traces-spans' },
];

test.describe("OSS Enterprise feature hidden Regression", () => {
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    const edition = await pm.editionFeaturesPage.detectEdition();
    test.skip(edition !== 'opensource', `Runs only on an OSS build (detected: ${edition})`);
  });

  test("the header AI button is absent @bug-16805 @P3 @regression @oss", async () => {
    await pm.editionFeaturesPage.expectAiButtonAbsent();
  });

  for (const { group, item, sibling } of HIDDEN_ROWS) {
    test(`the ${item} nav row is absent, not locked @bug-16805 @P3 @regression @oss`, async () => {
      await pm.editionFeaturesPage.expectNavRowAbsent(group, item, sibling);
      testLogger.info(`${item}: absent`);
    });
  }
});
