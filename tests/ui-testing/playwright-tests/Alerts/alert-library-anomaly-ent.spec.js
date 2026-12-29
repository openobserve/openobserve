const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const PageManager = require('../../pages/page-manager.js');
const testLogger = require('../utils/test-logger.js');
const {
  MANIFEST_GLOB,
  FILE_GLOB,
  makeEntry,
  buildManifest,
  routeLibrary,
} = require('../fixtures/alertLibraryFixture.js');

// No stream is created: with nothing ready the gallery opens unfiltered, so every card stays on screen.
test.describe('Alert Library Anomaly Alerts enterprise testcases', () => {
  test.describe.configure({ mode: 'parallel' });
  let pm;
  let lib;
  let scheduled;
  let anomalyAlert;
  let anomalyMissing;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    pm = new PageManager(page);
    lib = pm.alertLibraryPage;

    const rand = pm.alertsPage.generateRandomString().toLowerCase();
    const stream = `pw_lib_absent_${rand}`;
    const streamMissing = `pw_lib_absent_anom_${rand}`;

    scheduled = makeEntry(1, {
      name: `pw_lib_sched_${rand}`, title: 'PW Scheduled Alert', severity: 'critical',
      pack: 'observability', category: 'scheduled-signals', stream,
      required_streams: [stream],
    });
    anomalyAlert = makeEntry(2, {
      name: `pw_lib_anom_${rand}`, title: 'PW Anomaly Alert', severity: 'warning',
      pack: 'observability', category: 'anomaly-signals', stream,
      required_streams: [stream],
    });
    anomalyMissing = makeEntry(3, {
      name: `pw_lib_anom_missing_${rand}`, title: 'PW Anomaly Missing Alert', severity: 'info',
      pack: 'observability', category: 'anomaly-signals', stream: streamMissing,
      required_streams: [streamMissing],
    });

    // The page stamps alert_type from the array an entry came from, so anomaly entries carry none.
    const manifest = {
      ...buildManifest([scheduled]),
      format_version: '1.1.0',
      anomaly_alert_count: 2,
      anomaly_alerts: [anomalyAlert, anomalyMissing],
    };

    await routeLibrary(page, { manifest, entries: [scheduled, anomalyAlert, anomalyMissing] });
  });

  test.beforeEach(async () => {
    const buildType = await lib.detectBuildType();
    test.skip(buildType === 'opensource', 'Anomaly alerts are hidden on an OSS build');
  });

  test(
    'the alert-type facet appears and filtering to Anomaly narrows to anomaly cards only',
    { tag: ['@alert-library-anomaly', '@alerts', '@P0', '@all'] },
    async () => {
      await lib.openViaUrl();
      await lib.expectAlertTypeToggleVisible();
      await lib.pickAlertType('anomaly');
      await lib.expectCardVisible(anomalyAlert.id);
      await lib.expectCardAbsent(scheduled.id);
      await lib.pickAlertType('all');
      await lib.expectCardVisible(scheduled.id);
    },
  );

  test(
    'on a 390px screen the search field stays usable beside the type toggle',
    { tag: ['@alert-library-anomaly', '@alerts', '@P2', '@all'] },
    async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await lib.openViaUrl();
      await lib.expectCardVisible(scheduled.id);
      await lib.expectAlertTypeToggleVisible();
      expect(await lib.searchWidth()).toBeGreaterThanOrEqual(160);

      await lib.search('PW Scheduled');
      await lib.expectCardVisible(scheduled.id);
      await lib.expectCardAbsent(anomalyAlert.id);
    },
  );
});
