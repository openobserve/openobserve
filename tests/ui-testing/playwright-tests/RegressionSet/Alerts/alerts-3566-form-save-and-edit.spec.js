// Copyright 2026 OpenObserve Inc.

// #17662 (o2-enterprise#3566): an unchanged edit keeps stored fields, a 0 threshold saves, and Save checks the SQL first.

const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  STREAM,
  DEST,
  uniq,
  simpleAlert,
  createAlertForId,
  getAlert,
  findAlertId,
  deleteAlertInFolder,
  seedAlertFixturesOnce,
} = require("../../utils/alerts-api-helpers.js");

test.describe(
  "Alerts — form save and edit fixes (#17662)",
  {
    tag: ["@alerts", "@alertsEditKeepsFields", "@regression"],
  },
  () => {
    let pm;
    let created = [];
    let createdNames = [];

    test.beforeEach(async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      pm = new PageManager(page);
      created = [];
      createdNames = [];
      await seedAlertFixturesOnce(page);
      await navigateToBase(page);
    });

    test.afterEach(async ({ page }) => {
      for (const name of createdNames)
        created.push(await findAlertId(page, name));
      for (const id of created) await deleteAlertInFolder(page, id, "default");
    });

    test("notify_on_warning off and a 90 s hold survive a Save with no changes", async ({
      page,
    }) => {
      const payload = simpleAlert(uniq("auto_3566_keep"));
      payload.trigger_condition.notify_on_warning = false;
      payload.pending_period_sec = 90;
      const id = await createAlertForId(page, payload);
      created.push(id);
      expect(
        (await getAlert(page, id)).trigger_condition.notify_on_warning,
      ).toBe(false);

      const put = await pm.alertFormRegressionPage.saveUnchanged(id);
      expect(put.status(), await put.text()).toBe(200);
      const stored = await getAlert(page, id);
      expect(stored.trigger_condition.notify_on_warning).toBe(false);
      expect(stored.pending_period_sec).toBe(90);
    });

    test("a context attribute with an empty value survives a Save with no changes", async ({
      page,
    }) => {
      const payload = simpleAlert(uniq("auto_3566_ctx"));
      payload.context_attributes = { team: "", tier: "1" };
      const id = await createAlertForId(page, payload);
      created.push(id);
      expect((await getAlert(page, id)).context_attributes).toEqual({
        team: "",
        tier: "1",
      });

      const put = await pm.alertFormRegressionPage.saveUnchanged(id);
      expect(put.status(), await put.text()).toBe(200);
      const stored = await getAlert(page, id);
      expect(stored.context_attributes).toEqual({ team: "", tier: "1" });
    });

    test("an alert with threshold 0 can be saved from the form", async ({
      page,
    }) => {
      const payload = simpleAlert(uniq("auto_3566_zero"));
      payload.trigger_condition.threshold = 0;
      const id = await createAlertForId(page, payload);
      created.push(id);

      const put = await pm.alertFormRegressionPage.saveUnchanged(id);
      expect(put.status(), await put.text()).toBe(200);
      const stored = await getAlert(page, id);
      expect(stored.trigger_condition.threshold).toBe(0);
    });

    test("Save pressed straight from the SQL editor refuses SQL that does not run", async ({
      page,
    }) => {
      const name = uniq("auto_3566_badsql");
      createdNames.push(name);
      await pm.alertSaveQueryModePage.openNewAlert();
      await pm.alertSaveQueryModePage.selectStream(STREAM);
      await pm.alertSaveQueryModePage.selectDestination(DEST);
      await pm.alertSaveQueryModePage.setName(name);
      await pm.alertSaveQueryModePage.selectQueryMode("sql");
      await pm.alertFormRegressionPage.typeSqlAndSave(
        `SELECT histogram(_timestamp) AS ts, no_such_fn(level) AS cnt FROM "${STREAM}" GROUP BY ts`,
      );

      await pm.alertFormRegressionPage.expectStillEditing();
      expect(
        await findAlertId(page, name),
        "an alert whose SQL fails the check must not be saved",
      ).toBeUndefined();
    });
  },
);
