// openobserve#17635: each network device card withholds its install command until a device is entered.

const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const PageManager = require("../../pages/page-manager.js");
const { getOrgIdentifier } = require("../utils/cloud-auth.js");

const CARDS = [
  { slug: "snmp", label: "SNMP", devices: "10.0.0.1,10.0.0.2" },
  { slug: "gnmi", label: "gNMI", devices: "10.0.0.1:6030,10.0.0.2:57400" },
  {
    slug: "redfish",
    label: "Redfish",
    devices: "https://10.0.0.11,https://10.0.0.12:8443",
  },
];

test.describe("Ingestion Setup Cards — network devices", () => {
  test.describe.configure({ mode: "parallel" });
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  for (const card of CARDS) {
    test(
      `${card.label} card withholds the install command until a device is entered`,
      {
        tag: ["@ingestion", "@networking", "@all", "@P1"],
      },
      async () => {
        const orgId = getOrgIdentifier();
        await pm.ingestionConfigPage.navigateToIntegration(
          `/ingestion/networking/${card.slug}`,
          orgId,
        );
        await pm.ingestionConfigPage.expectStepVisible("install");

        expect(
          await pm.ingestionConfigPage.getVariantInputValue("devices"),
        ).toBe("");
        await pm.ingestionConfigPage.expectVariantWarning("install", true);
        await pm.ingestionConfigPage.expectStepCodePresent("install", false);

        await pm.ingestionConfigPage.fillVariantInput("devices", card.devices);
        await pm.ingestionConfigPage.expectVariantWarning("install", false);
        await pm.ingestionConfigPage.expectStepCodePresent("install", true);
        const code = await pm.ingestionConfigPage.getStepCodeText("install");
        expect(code).toContain(`${card.slug}/install.sh`);
        expect(code).toContain(`--devices '${card.devices}'`);

        await pm.ingestionConfigPage.fillVariantInput("devices", "");
        await pm.ingestionConfigPage.expectVariantWarning("install", true);
        await pm.ingestionConfigPage.expectStepCodePresent("install", false);
        testLogger.info(
          `${card.label} install command follows the device list`,
        );
      },
    );
  }
});
