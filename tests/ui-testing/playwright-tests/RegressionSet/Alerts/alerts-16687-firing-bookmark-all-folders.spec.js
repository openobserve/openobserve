// Copyright 2026 OpenObserve Inc.

const { randomUUID } = require('crypto');
const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { api, urls, ingest, simpleAlert } = require('../../utils/alerts-api-helpers.js');
const { waitFiring } = require('../../utils/alert-ack-mute-helpers.js');

test.describe('Old /alerts/firing bookmark (#16687)', {
  tag: ['@alerts', '@quickFilterCards', '@regression', '@P1', '@alertsRegression', '@all'],
}, () => {
  let pm;
  let created;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    created = { folderIds: [], alertSeed: null, firingStreams: [] };
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test.afterEach(async () => {
    for (const folderId of created.folderIds) {
      for (const alert of await pm.apiCleanup.fetchAlertsInFolder(folderId)) {
        await pm.apiCleanup.deleteAlert(alert.alert_id, folderId);
      }
      await pm.apiCleanup.deleteFolder(folderId);
    }
    if (created.alertSeed) {
      await pm.apiCleanup.deleteAlertDestination(created.alertSeed.destinationName);
      await pm.apiCleanup.deleteAlertTemplate(created.alertSeed.templateName);
      await pm.apiCleanup.deleteStream(created.alertSeed.streamName);
    }
    for (const stream of created.firingStreams) await pm.apiCleanup.deleteStream(stream);
  });

  test('an old /alerts/firing bookmark opens the Firing tile across every folder (#16687)', async ({ page }) => {
    test.setTimeout(6 * 60 * 1000);
    const seed = `e2e_qfc_bookmark_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const folderA = await pm.apiCleanup.createAlertFolder(`${seed}_a`);
    created.folderIds.push(folderA.folderId);
    const folderB = await pm.apiCleanup.createAlertFolder(`${seed}_b`);
    created.folderIds.push(folderB.folderId);
    created.alertSeed = {};
    const seeded = await pm.apiCleanup.seedAlertsInFolder(folderA.folderId, 1, seed, { sink: created.alertSeed });
    const quiet = seeded.alerts.map((a) => a.name);

    const firing = [folderA, folderB].map((folder, i) => {
      const alert = { name: `${seed}_fires_${i}`, stream: `${seed}_fires_s${i}`, folder: folder.folderId };
      alert.feed = () => ingest(page, alert.stream, [{ i: 1 }, { i: 2 }, { i: 3 }]);
      created.firingStreams.push(alert.stream);
      return alert;
    });
    for (const alert of firing) {
      await alert.feed();
      const payload = Object.assign(simpleAlert(alert.name), {
        stream_name: alert.stream,
        destinations: [created.alertSeed.destinationName],
      });
      Object.assign(payload.trigger_condition, { frequency: 1, period: 1, threshold: 1, silence: 0 });
      const resp = await api(page, 'post', `${urls().v2}/alerts?folder=${alert.folder}`, payload);
      expect(resp.status(), await resp.text()).toBe(200);
    }
    await Promise.all(firing.map((alert) => waitFiring(page, alert)));

    const qfc = pm.quickFilterCardsPage;
    await qfc.gotoLegacyFiringBookmark();
    await expect(page).toHaveURL(/\/web\/alerts\?/);
    await qfc.expectCardSelected('alerts', 'firing', true);
    // The shared org's firing rows can push ours past page one, so narrow to this run's seed first.
    await qfc.searchAlerts(seed);
    await qfc.expectRows('alerts', { count: firing.length, shown: firing.map((a) => a.name), hidden: quiet });
  });
});
