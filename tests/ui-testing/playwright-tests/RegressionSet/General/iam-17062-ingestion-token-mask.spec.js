// #17062 (fix #17281): the Ingestion Tokens table masks each credential until its eye is clicked.
const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { isCloudEnvironment } = require("../../utils/cloud-auth.js");

test.describe("Ingestion token masking regression", () => {
  test.skip(
    isCloudEnvironment(),
    "the Ingestion Tokens tab is not on the cloud UI",
  );
  let pm;
  let name;
  let created;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    created = false;
    name = `mask_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  });

  test.afterEach(async () => {
    if (!created) return;
    const disabled = await pm.ingestionTokensPage.disableTokenViaApi(name);
    expect(disabled.status(), `disable ${name}: ${await disabled.text()}`).toBe(
      200,
    );
  });

  test("the Authorization credential shows masked, reveals on the eye and masks again @bug-17062 @P2 @regression @ingestionTokens", async () => {
    const { token } = await pm.ingestionTokensPage.createTokenViaApi(name);
    created = true;
    const credential = Buffer.from(`${name}:${token}`).toString("base64");

    await pm.ingestionTokensPage.gotoIamPage();
    await pm.ingestionTokensPage.gotoIngestionTokensTab();
    await pm.ingestionTokensPage.expectRowMasked(name, credential);
    await expect(pm.ingestionTokensPage.tokenRowByName(name)).not.toContainText(
      token,
    );

    await pm.ingestionTokensPage.toggleAuthorizationReveal(name);
    await expect(pm.ingestionTokensPage.tokenRowByName(name)).toContainText(
      `Basic ${credential}`,
    );

    await pm.ingestionTokensPage.toggleAuthorizationReveal(name);
    await pm.ingestionTokensPage.expectRowMasked(name, credential);
    testLogger.info(`token ${name} masked, revealed and masked again`);
  });

  test("the Splunk HEC token shows masked, reveals on its own eye and masks again @bug-17062 @P2 @regression @ingestionTokens", async () => {
    const { token, splunk_token: splunkToken } =
      await pm.ingestionTokensPage.createTokenViaApi(name, {
        splunkToken: true,
      });
    expect(splunkToken).toBeTruthy();
    const credential = Buffer.from(`${name}:${token}`).toString("base64");

    await pm.ingestionTokensPage.gotoIamPage();
    await pm.ingestionTokensPage.gotoIngestionTokensTab();
    await pm.ingestionTokensPage.expectRowMasked(name, credential);
    await pm.ingestionTokensPage.expectSplunkMasked(name, splunkToken);

    await pm.ingestionTokensPage.toggleSplunkReveal(name);
    await pm.ingestionTokensPage.expectSplunkRevealed(name, splunkToken);
    await pm.ingestionTokensPage.expectRowMasked(name, credential);

    await pm.ingestionTokensPage.toggleSplunkReveal(name);
    await pm.ingestionTokensPage.expectSplunkMasked(name, splunkToken);
    testLogger.info(
      `token ${name} Splunk column masked, revealed and masked again`,
    );
  });
});
