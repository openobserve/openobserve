const { randomInt } = require("crypto");
const {
  test,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  isEnterpriseBuild,
  seedStaleLlmSpan,
  seedLlmAndPlainUserSpans,
  deleteTraceStream,
} = require("../../utils/ai-obs-seed-api.js");

const STAMP = `${Date.now()}${randomInt(1000)}`;
const MIXED_STREAM = `ovn_c_aiu_mixed_${STAMP}`;
const STALE_STREAM = `ovn_c_aiu_stale_${STAMP}`;
const LLM_USER = `llm-user-${STAMP}`;
const PLAIN_USER = `plain-user-${STAMP}`;

test.describe(
  "AI Observability Users lists only LLM users (#17378)",
  { tag: ["@aiObservability", "@regression", "@P2", "@enterprise"] },
  () => {
    test.describe.configure({ mode: "serial" });
    let enterprise = false;
    let pm;

    test.beforeAll(async () => {
      enterprise = await isEnterpriseBuild();
      if (!enterprise) return;
      await seedLlmAndPlainUserSpans(MIXED_STREAM, STAMP, {
        llmUser: LLM_USER,
        plainUser: PLAIN_USER,
      });
      await seedStaleLlmSpan(STALE_STREAM, STAMP);
    });

    test.afterAll(async () => {
      if (!enterprise) return;
      await deleteTraceStream(MIXED_STREAM);
      await deleteTraceStream(STALE_STREAM);
    });

    test.beforeEach(async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      test.skip(!enterprise, "AI observability is enterprise-only");
      await navigateToBase(page);
      pm = new PageManager(page);
    });

    test("a mixed stream lists the user with an LLM trace and not the plain HTTP user", async () => {
      await pm.aiUsersPage.gotoForStream(MIXED_STREAM);
      await pm.aiUsersPage.expectUserListed(LLM_USER);
      await pm.aiUsersPage.expectUserNotListed(PLAIN_USER);
    });

    test("an LLM stream with no LLM span in the window says so instead of listing users", async () => {
      await pm.aiUsersPage.gotoForStream(STALE_STREAM);
      await pm.aiUsersPage.expectNoLlmSpansFor(STALE_STREAM);
    });
  },
);
