// Copyright 2026 OpenObserve Inc.
//
// Anomaly Detection — end-to-end suite.
//
// Anomaly detection is an alert *type*, not a module: it lives behind the
// `anomalyDetection` tab on the Alerts list and is edited in the AddAlert
// wizard's anomaly-config / anomaly-alerting tabs. This file is the single
// anomaly suite — it replaces the former Anomaly/ folder and the separate
// anomaly-detection-form-validation spec.
//
// ENTERPRISE-ONLY. `anomaly_detection_enabled` is false unless the binary is
// built with --features enterprise, and OSS CI is not, so every test here skips
// there. Deliberately absent from the OSS ci_matrix.json — build-ci-matrix.js
// rejects a spec listed in both the base and the overlay — and registered in
// o2-enterprise's ci_matrix.ent.json under `append.Alerts` instead.

const http = require('http');
const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { TIME_SHIFT_METRIC, seedTimeShiftMetric } = require('../utils/metrics-explore-seed.js');
const { listAnomalyDetections, triggerAnomalyDetection, getAnomalyHistory, deleteDestination, deleteTemplate, createAnomalyViaApi, waitForAnomalyListed, createMockDestination, destinationExists, searchSql, seedAnomalyStream, waitForStream,
  triggerAnomalyTraining, waitForAnomalyTrained } = require('../utils/api-helper.js');

test.describe('Anomaly Detection', () => {
  let pm;
  // One value per run so the lifecycle chain can hand names between tests.
  // Timestamp ALONE is not unique per worker: workers start within the same
  // millisecond window and Date.now().slice(-6) then collides, so two of them
  // share template/destination/anomaly names — the create 500s on a duplicate
  // key and one worker's cleanup deletes the other's fixtures. The random
  // suffix is what actually makes the run id unique.
  const randomValue = `${Date.now().toString().slice(-6)}${Math.random().toString(36).slice(2, 8)}`;
  const testStreamName = 'e2e_automate';
  // Unique per call: tests own their own records now, and two parallel tests
  // asking for the same suffix must not collide on one name.
  let seq = 0;
  const anomalyName = (suffix) => `E2E_Anomaly_${suffix}${++seq}_${randomValue}`;

  // The Add button needs a template, and the alerting tests pick a destination,
  // so both exist before any wizard test opens.
  const prerequisiteTemplateName = `e2e_anomaly_template_${randomValue}`;
  const prerequisiteDestinationName = `e2e_anomaly_dest_${randomValue}`;


  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);

    await navigateToBase(page);
    pm = new PageManager(page);

    await pm.alertTemplatesPage.ensureTemplateExists(prerequisiteTemplateName);
    // Created through the API, like the template above, rather than driven
    // through the destinations form. The URL must be routable and absolute:
    // the SSRF guard rejects bare placeholders ("relative URL without a base")
    // and private IPs, and a silently failed create leaves every test without
    // the destination it later selects.
    const dest = await createMockDestination(
      page,
      prerequisiteDestinationName,
      prerequisiteTemplateName,
    );
    // beforeEach runs before every test, so only the first call in a worker
    // actually creates it; the rest come back 400 "already exists" (not 409).
    // Assert the destination EXISTS rather than pinning a status code — that
    // is what the tests depend on, and it survives the API changing its mind.
    if (dest.status !== 200) {
      expect(
        await destinationExists(page, prerequisiteDestinationName),
        `destination ${prerequisiteDestinationName} missing; create returned ${dest.status}: ${JSON.stringify(dest.data)}`,
      ).toBe(true);
    }

    // Presence of the tab is the only honest feature check — AlertList coerces
    // activeTab back to "all" without rewriting ?tab=, so the URL always lies.
    const available = await pm.anomalyDetectionPage.isAnomalyDetectionAvailable();
    test.skip(!available, 'Anomaly Detection is disabled on this build (OSS, or ZO_ANOMALY_DETECTION_DISABLED)');

    await pm.anomalyDetectionPage.navigateToAnomalyTab();
  });

  test.afterEach(async ({}, testInfo) => {
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  // ════════════════════════════════════════════════════════════════════════
  // Form validation — the wizard never disables Save; it validates on click
  // ════════════════════════════════════════════════════════════════════════

  test.describe('Form validation', () => {
    test('blank name blocks save and paints the name field', {
      tag: ['@anomaly', '@P0', '@smoke', '@all'],
    }, async () => {
      await pm.anomalyDetectionPage.openAddAnomalyWizard();

      // OForm keeps submit enabled and validates on click, so the offending
      // field gets painted rather than the user guessing why a grey button
      // does nothing.
      await expect(pm.anomalyDetectionPage.getSaveBtnLocator()).toBeEnabled();
      await pm.anomalyDetectionPage.save();

      await expect(pm.anomalyDetectionPage.getNameErrorLocator()).toHaveText('Anomaly name is required.');
      await pm.anomalyDetectionPage.expectSaveNamesIssues();

      await pm.anomalyDetectionPage.cancel();
    });

    test('stream type select is present when the wizard opens', {
      tag: ['@anomaly', '@P0', '@smoke', '@all'],
    }, async ({ page }) => {
      await pm.anomalyDetectionPage.openAddAnomalyWizard();
      await expect(pm.anomalyDetectionPage.getStreamTypeSelectLocator()).toBeVisible();
      await pm.anomalyDetectionPage.cancel();
    });

    test('cancel closes the wizard and returns to the list', {
      tag: ['@anomaly', '@P2', '@functional', '@all'],
    }, async ({ page }) => {
      await pm.anomalyDetectionPage.openAddAnomalyWizard();
      await pm.anomalyDetectionPage.cancel();
      await expect(pm.anomalyDetectionPage.getListTableLocator()).toBeVisible();
    });

    test('notifications with no destination show a note, not an error', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async () => {
      await pm.anomalyDetectionPage.openAddAnomalyWizard();
      await pm.anomalyDetectionPage.fillBasicSetup(anomalyName('destreq'), 'logs', testStreamName);
      await pm.anomalyDetectionPage.openAlertingTab();
      await pm.anomalyDetectionPage.toggleNotifications(true);

      await expect(pm.anomalyDetectionPage.getDestinationNoteLocator()).toBeVisible();
      await pm.anomalyDetectionPage.cancel();
    });

    test('SQL mode rejects aliasing the timestamp column', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async ({ page }) => {
      await pm.anomalyDetectionPage.openAddAnomalyWizard();
      await pm.anomalyDetectionPage.fillBasicSetup(anomalyName('alias'), 'logs', testStreamName);
      await pm.anomalyDetectionPage.openConfigTab();
      await pm.anomalyDetectionPage.selectQueryMode('custom_sql');
      await pm.anomalyDetectionPage.setCustomSql(
        `SELECT histogram(_timestamp) AS _timestamp, count(*) AS value FROM "${testStreamName}"`,
      );
      await pm.anomalyDetectionPage.save();

      // Bare-Monaco errors only render after the first submit attempt.
      await expect(
        pm.anomalyDetectionPage.getCustomSqlTimestampErrorLocator(),
      ).toBeVisible();
      await pm.anomalyDetectionPage.cancel();
    });

    test('empty SQL in custom_sql mode blocks save', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async ({ page }) => {
      await pm.anomalyDetectionPage.openAddAnomalyWizard();
      await pm.anomalyDetectionPage.fillBasicSetup(anomalyName('emptysql'), 'logs', testStreamName);
      await pm.anomalyDetectionPage.openConfigTab();
      await pm.anomalyDetectionPage.selectQueryMode('custom_sql');
      // The mode switch seeds a default query, so the editor has to be emptied
      // to reach the required-SQL state at all.
      await pm.anomalyDetectionPage.clearCustomSql();
      await pm.anomalyDetectionPage.save();

      await expect(
        pm.anomalyDetectionPage.getCustomSqlRequiredErrorLocator(),
      ).toBeVisible();
      await pm.anomalyDetectionPage.cancel();
    });
  });

  // ════════════════════════════════════════════════════════════════════════
  // Sensitivity — tier toggle and level input share the `band_width` field (k, in σ)
  // ════════════════════════════════════════════════════════════════════════

  test.describe('Sensitivity', () => {
    test.beforeEach(async () => {
      await pm.anomalyDetectionPage.openAddAnomalyWizard();
      await pm.anomalyDetectionPage.fillBasicSetup(anomalyName('sens'), 'logs', testStreamName);
      await pm.anomalyDetectionPage.openConfigTab();
    });

    test.afterEach(async () => {
      await pm.anomalyDetectionPage.cancel();
    });

    test('each tier writes its band width into the shared level field', {
      tag: ['@anomaly', '@P0', '@smoke', '@all'],
    }, async () => {
      for (const [tier, level] of [[4, '4'], [3, '3'], [2.5, '2.5']]) {
        await pm.anomalyDetectionPage.selectSensitivityTier(tier);
        expect(await pm.anomalyDetectionPage.getSensitivityLevel()).toBe(level);
        expect(await pm.anomalyDetectionPage.getActiveSensitivityTier()).toBe(tier);
      }
    });

    test('a new alert starts at Auto, with a read-only auto level', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async () => {
      expect(await pm.anomalyDetectionPage.getActiveSensitivityTier()).toBe('auto');
      const autoLevel = pm.anomalyDetectionPage.getSensitivityAutoLevelLocator();
      await expect(autoLevel).toBeVisible();
      await expect(autoLevel).toContainText('Auto level');
      await expect(autoLevel).toContainText('Available after training');
      await expect(pm.anomalyDetectionPage.getSensitivityLevelLocator()).toBeHidden();
    });

    test('Auto clears an override back to the read-only auto level', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async () => {
      await pm.anomalyDetectionPage.selectSensitivityTier(4);
      expect(await pm.anomalyDetectionPage.getSensitivityLevel()).toBe('4');
      await pm.anomalyDetectionPage.selectSensitivityTier('auto');
      expect(await pm.anomalyDetectionPage.getActiveSensitivityTier()).toBe('auto');
      await expect(pm.anomalyDetectionPage.getSensitivityLevelLocator()).toBeHidden();
      await expect(pm.anomalyDetectionPage.getSensitivityAutoLevelLocator()).toBeVisible();
      await expect(pm.anomalyDetectionPage.getSensitivityHintLocator()).toHaveText(
        'Auto will learn a level from your history.',
      );
    });

    test('typing a tier value lights that tier up', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async () => {
      // The level input renders only for a non-Auto tier.
      await pm.anomalyDetectionPage.selectSensitivityTier(4);
      await pm.anomalyDetectionPage.setSensitivityLevel(2.5);
      expect(await pm.anomalyDetectionPage.getActiveSensitivityTier()).toBe(2.5);
    });

    test('an off-tier level is accepted with no tier selected', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async () => {
      await pm.anomalyDetectionPage.selectSensitivityTier(3);
      await pm.anomalyDetectionPage.setSensitivityLevel(3.5);
      await expect(pm.anomalyDetectionPage.getSensitivityErrorLocator()).toBeHidden();
      expect(await pm.anomalyDetectionPage.getActiveSensitivityTier()).toBeNull();
      await expect(pm.anomalyDetectionPage.getSensitivityCustomLocator()).toHaveText('Custom sensitivity');
    });

    test('a manual level on an untrained config says a trained model is required', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async () => {
      const hint = pm.anomalyDetectionPage.getSensitivityHintLocator();
      for (const tier of [3, 4]) {
        await pm.anomalyDetectionPage.selectSensitivityTier(tier);
        await expect(hint).toBeVisible();
        await expect(hint).toHaveText('A trained model is required before detection can run.');
      }
    });

    test('the hint does not vary with the resolution', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async () => {
      await pm.anomalyDetectionPage.selectSensitivityTier(3);
      await pm.anomalyDetectionPage.setHistogramInterval(5, 'm');
      const atFiveMinutes = await pm.anomalyDetectionPage.getSensitivityHintLocator().textContent();

      await pm.anomalyDetectionPage.setHistogramInterval(1, 'h');
      await expect(pm.anomalyDetectionPage.getSensitivityHintLocator()).toHaveText(atFiveMinutes);
    });

    for (const [label, value] of [['below the floor', 0.5], ['above the ceiling', 10.5]]) {
      test(`rejects a ${label} band width`, {
        tag: ['@anomaly', '@P1', '@functional', '@all'],
      }, async () => {
        await pm.anomalyDetectionPage.selectSensitivityTier(3);
        await pm.anomalyDetectionPage.setSensitivityLevel(value);
        await pm.anomalyDetectionPage.save();
        await expect(pm.anomalyDetectionPage.getSensitivityErrorLocator()).toHaveText(
          'Enter a band width from 1 to 10.',
        );
      });
    }

    test('the hint is suppressed while the level is invalid', {
      tag: ['@anomaly', '@P2', '@functional', '@all'],
    }, async () => {
      await pm.anomalyDetectionPage.selectSensitivityTier(3);
      await pm.anomalyDetectionPage.setSensitivityLevel(0.5);
      await expect(pm.anomalyDetectionPage.getSensitivityHintLocator()).toBeHidden();
    });

    test('the level control is labeled Level and measured in σ', {
      tag: ['@anomaly', '@P0', '@smoke', '@all'],
    }, async () => {
      await pm.anomalyDetectionPage.selectSensitivityTier(3);
      const label = pm.anomalyDetectionPage.getSensitivityLevelLabelLocator();
      await expect(label).toBeVisible();
      await expect(label).toHaveText('Level');
      await expect(pm.anomalyDetectionPage.getSensitivityLevelLocator()).toContainText('σ');
    });

    test('clearing a manual level keeps manual mode and blocks save', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async () => {
      await pm.anomalyDetectionPage.selectSensitivityTier(3);
      await pm.anomalyDetectionPage.setSensitivityLevel('');

      // Clearing must not silently revert to Auto: the manual input stays and
      // the Auto readout stays hidden.
      await expect(pm.anomalyDetectionPage.getSensitivityLevelLocator()).toBeVisible();
      await expect(pm.anomalyDetectionPage.getSensitivityAutoLevelLocator()).toBeHidden();

      await pm.anomalyDetectionPage.save();

      await expect(pm.anomalyDetectionPage.getSensitivityErrorLocator()).toHaveText(
        'Enter a band width from 1 to 10.',
      );
      await expect(pm.anomalyDetectionPage.getSensitivityHintLocator()).toBeHidden();
    });
  });

  // ════════════════════════════════════════════════════════════════════════
  // Trained Auto level readout — a model's learned k read back from the readout
  // ════════════════════════════════════════════════════════════════════════

  test.describe('Trained Auto level readout', () => {
    test.describe.configure({ mode: 'parallel' });

    test('a trained config shows Current level with the learned k in the Auto readout', {
      tag: ['@anomaly', '@P2', '@functional', '@all'],
    }, async ({ page }) => {
      test.slow();

      const seededStream = `anomaly_autolevel_${randomValue}`;
      const seed = await seedAnomalyStream(page, seededStream, {
        hours: 4,
        bucketSeconds: 60,
        baseline: 10,
        spikeValue: 120,
        spikeBuckets: 4,
        spikeOffset: 70,
      });
      expect(seed.status, `seeding ${seededStream} failed: ${JSON.stringify(seed.data)}`).toBe(200);
      await waitForStream(page, seededStream);

      // No band_width on an API-created config: it stays Auto, so the readout
      // is the only sensitivity control that can surface the learned level.
      const name = anomalyName('autolevel');
      const id = await createAnomalyViaApi(page, name, {
        streamName: seededStream,
        histogramInterval: '1m',
      });

      const trainStarted = await triggerAnomalyTraining(page, id);
      expect([200, 202]).toContain(trainStarted.status);
      const trained = await waitForAnomalyTrained(page, id);
      expect(trained.is_trained).toBe(true);

      // The list is fetched once when the tab mounts, so reload before opening
      // the editor — the freshly created config is otherwise absent.
      await waitForAnomalyListed(page, name);
      await page.reload();
      await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
      await pm.anomalyDetectionPage.navigateToAnomalyTab();
      await pm.anomalyDetectionPage.searchAnomaly(name);
      await pm.anomalyDetectionPage.openEdit(name);
      await pm.anomalyDetectionPage.openConfigTab();

      // The learned value depends on the seed, so assert the shape, not a literal.
      const autoLevel = pm.anomalyDetectionPage.getSensitivityAutoLevelLocator();
      await expect(autoLevel).toContainText('Current level');
      await expect(autoLevel).toContainText(/\d+(\.\d+)?σ/);
      await expect(pm.anomalyDetectionPage.getSensitivityLevelLocator()).toBeHidden();

      await pm.anomalyDetectionPage.cancel();
    });
  });

  // ════════════════════════════════════════════════════════════════════════
  // Builder mode — filters and the read-only SQL preview
  // ════════════════════════════════════════════════════════════════════════

  test.describe('Builder mode', () => {
    test.beforeEach(async () => {
      await pm.anomalyDetectionPage.openAddAnomalyWizard();
      await pm.anomalyDetectionPage.fillBasicSetup(anomalyName('builderui'), 'logs', testStreamName);
      await pm.anomalyDetectionPage.openConfigTab();
    });

    test.afterEach(async () => {
      await pm.anomalyDetectionPage.cancel();
    });

    test('the detection-function field appears only for non-count functions', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async ({ page }) => {
      const fieldSelect = pm.anomalyDetectionPage.getDetectionFunctionFieldLocator();
      await expect(fieldSelect).toBeHidden();

      await pm.anomalyDetectionPage.selectDetectionFunction('avg');
      await expect(fieldSelect).toBeVisible();

      await pm.anomalyDetectionPage.selectDetectionFunction('count');
      await expect(fieldSelect).toBeHidden();
    });

    test('filters can be added and removed', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async () => {
      const rows = pm.anomalyDetectionPage.getFilterRows();
      const initial = await rows.count();

      await pm.anomalyDetectionPage.addFilter('kubernetes_namespace_name', '=', 'ziox');
      await expect(rows).toHaveCount(initial + 1);

      await expect(pm.anomalyDetectionPage.filterBuilder().chip('kubernetes_namespace_name'))
        .toContainText('ziox');

      await pm.anomalyDetectionPage.removeFilter('kubernetes_namespace_name');
      await expect(rows).toHaveCount(initial);
    });

    // #17703 removed the read-only SQL preview; switching to SQL now seeds the editor with the builder's query.
    test('switching to SQL carries the builder configuration into the query', {
      tag: ['@anomaly', '@P0', '@smoke', '@all'],
    }, async () => {
      // Every pick differs from the default (count, 5m, no filter), so only a real carry-over can produce them.
      await pm.anomalyDetectionPage.selectDetectionFunction('avg');
      await pm.anomalyDetectionPage.selectDetectionFunctionField('took');
      await pm.anomalyDetectionPage.setHistogramInterval(7, 'm');
      await pm.anomalyDetectionPage.addFilter('kubernetes_namespace_name', '=', 'ziox');

      const sql = await pm.anomalyDetectionPage.getBuilderSqlViaSqlMode();
      // The anomaly query must alias its time column as time_bucket and its
      // measure as value — that contract is what the seeded query proves.
      expect(sql).toContain("histogram(_timestamp, '7m') AS time_bucket");
      expect(sql).toContain('avg(took) AS value');
      expect(sql).toMatch(/WHERE\s+kubernetes_namespace_name = 'ziox'/);
      expect(sql).toContain(testStreamName);
      expect(sql).not.toContain('count(*)');
      for (const [value, unit] of [[7, 'm'], [5, 'm']]) {
        expect(sql.trim()).not.toBe(pm.anomalyDetectionPage.anomalyDefaultSql(testStreamName, value, unit));
      }
    });

    test('custom_sql mode swaps the builder measure for the SQL editor', {
      tag: ['@anomaly', '@P2', '@functional', '@all'],
    }, async ({ page }) => {
      await expect(pm.anomalyDetectionPage.getDetectionFunctionLocator()).toBeVisible();
      await expect(pm.anomalyDetectionPage.getCustomSqlLocator()).toBeHidden();
      await pm.anomalyDetectionPage.selectQueryMode('custom_sql');
      await expect(pm.anomalyDetectionPage.getCustomSqlLocator()).toBeVisible();
      // The fixed measure alias the server builds and reads (src/core/src/anomaly_detection.rs `AS value`).
      await expect(pm.anomalyDetectionPage.getMeasureSqlValueLocator()).toHaveText('value');
      await expect(pm.anomalyDetectionPage.getDetectionFunctionLocator()).toBeHidden();
    });

    test('the Detection Function label explains p50/p95/p99 measure a field, not sensitivity', {
      tag: ['@anomaly', '@P2', '@functional', '@all'],
    }, async () => {
      const info = pm.anomalyDetectionPage.getDetectionFunctionInfoLocator();
      await expect(info).toBeVisible();

      await info.hover();
      const tooltip = pm.anomalyDetectionPage.getTooltipContentLocator();
      await expect(tooltip).toBeVisible();
      await expect(tooltip).toContainText('p95');
      await expect(tooltip).toContainText('field');
      await expect(tooltip).not.toContainText('sensitivity');
    });
  });

  // ════════════════════════════════════════════════════════════════════════
  // Data preview — auto-loads, no "Load preview" button any more
  // ════════════════════════════════════════════════════════════════════════

  test.describe('Data preview', () => {
    test('empty until a stream is chosen, then populates on its own', {
      tag: ['@anomaly', '@P0', '@smoke', '@all'],
    }, async () => {
      await pm.anomalyDetectionPage.openAddAnomalyWizard();
      await expect(pm.anomalyDetectionPage.getDataPreviewEmptyLocator()).toBeVisible();

      await pm.anomalyDetectionPage.fillBasicSetup(anomalyName('preview'), 'logs', testStreamName);

      // Edits are debounced 600ms before the query fires; nothing is clicked.
      await pm.anomalyDetectionPage.waitForDataPreview();
      await expect(pm.anomalyDetectionPage.getDataPreviewEmptyLocator()).toBeHidden();

      await pm.anomalyDetectionPage.cancel();
    });

    test('a mid-edit blank interval keeps the last chart instead of blanking', {
      tag: ['@anomaly', '@P2', '@functional', '@all'],
    }, async () => {
      await pm.anomalyDetectionPage.openAddAnomalyWizard();
      await pm.anomalyDetectionPage.fillBasicSetup(anomalyName('previewedit'), 'logs', testStreamName);
      await pm.anomalyDetectionPage.waitForDataPreview();

      await pm.anomalyDetectionPage.openConfigTab();
      await pm.anomalyDetectionPage.clearHistogramInterval();

      // canPreview goes false, which blocks the query but must not tear the
      // chart down — the empty state means "nothing to preview", not "invalid".
      await expect(pm.anomalyDetectionPage.getDataPreviewChartLocator()).toBeVisible();

      await pm.anomalyDetectionPage.cancel();
    });

    test('the preview caption appears once a stream is chosen and says unusual values are marked after training', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async () => {
      await pm.anomalyDetectionPage.openAddAnomalyWizard();
      // The empty state is the "nothing to preview" hint, never a caption.
      await expect(pm.anomalyDetectionPage.getDataPreviewCaptionLocator()).toBeHidden();

      await pm.anomalyDetectionPage.fillBasicSetup(anomalyName('caption'), 'logs', testStreamName);
      await pm.anomalyDetectionPage.waitForDataPreview();

      const caption = pm.anomalyDetectionPage.getDataPreviewCaptionLocator();
      await expect(caption).toBeVisible();
      // en-US alerts.anomaly.previewCaption, reworded in 48e220f385 (no longer points at Detection results).
      await expect(caption).toContainText('A sample of the data this alert will watch');
      await expect(caption).toContainText('Unusual values are marked after training finishes.');

      await pm.anomalyDetectionPage.cancel();
    });
  });

  // ════════════════════════════════════════════════════════════════════════
  // Alerting step — priority, tags, destinations
  // ════════════════════════════════════════════════════════════════════════

  test.describe('Alerting configuration', () => {
    test.beforeEach(async () => {
      await pm.anomalyDetectionPage.openAddAnomalyWizard();
      await pm.anomalyDetectionPage.fillBasicSetup(anomalyName('alerting'), 'logs', testStreamName);
      await pm.anomalyDetectionPage.openAlertingTab();
    });

    test.afterEach(async () => {
      await pm.anomalyDetectionPage.cancel();
    });

    test('priority and tags are settable', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async ({ page }) => {
      await pm.anomalyDetectionPage.selectPriority(2);
      // Assert the rendered label, not data-test-selected-value: OSelect emits
      // that attribute only from its searchable trigger, and priority is a
      // non-searchable select rendered by the reka SelectTrigger branch.
      await expect(
        pm.anomalyDetectionPage.getPriorityTriggerLocator(),
      ).toContainText('P2');

      await pm.anomalyDetectionPage.addTags(['team-platform']);
      await expect(pm.anomalyDetectionPage.getTagsInputLocator()).toContainText('team-platform');
    });

    test('the destination picker appears only when notifications are on', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async ({ page }) => {
      const destination = pm.anomalyDetectionPage.getDestinationLocator();
      await pm.anomalyDetectionPage.toggleNotifications(false);
      await expect(destination).toBeHidden();

      await pm.anomalyDetectionPage.toggleNotifications(true);
      await expect(destination).toBeVisible();
    });

    test('the destination list can be refreshed', {
      tag: ['@anomaly', '@P2', '@functional', '@all'],
    }, async ({ page }) => {
      await pm.anomalyDetectionPage.toggleNotifications(true);
      await pm.anomalyDetectionPage.refreshDestinations();
      await expect(pm.anomalyDetectionPage.getDestinationLocator()).toBeVisible();
    });
  });

  // ════════════════════════════════════════════════════════════════════════
  // Lifecycle and detection charts
  //
  // Serial: these share one anomaly, created by the first test and deleted by
  // the last, and the charts read that same record. They sit under one parent
  // so the ordering is declared rather than depending across describes — and so
  // a failure here cannot abort the independent describes above.
  // ════════════════════════════════════════════════════════════════════════

  test.describe('Lifecycle and detection charts', () => {
    // Parallel, not serial. Only the two "creates ..." tests exercise the
    // wizard's creation path; the rest need a config to ACT on, so each makes
    // its own through the API (~1s versus ~15s of wizard) and owns it outright.
    // Sharing one record forced serial ordering, which made a single flake
    // retry the whole block — 11 tests retried three times on one CI run.
    test.describe.configure({ mode: 'parallel' });

    /**
     * A config for this test alone, so nothing it does can disturb another.
     *
     * Reloads after creating: the list is fetched when the tab mounts, and
     * beforeEach has already mounted it, so a record created through the API
     * afterwards is simply absent until the page refetches.
     */
    const ownAnomaly = async (page, suffix, opts) => {
      const name = anomalyName(suffix);
      await createAnomalyViaApi(page, name, opts);
      // Settle the backend before touching the UI: creation returns before the
      // record is queryable, so a reload can still render a list without it.
      await waitForAnomalyListed(page, name);
      await page.reload();
      await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
      await pm.anomalyDetectionPage.navigateToAnomalyTab();
      await pm.anomalyDetectionPage.searchAnomaly(name);
      await expect(
        pm.anomalyDetectionPage.getRow(name),
        `${name} was created via the API but never appeared in the list`,
      ).toBeVisible({ timeout: 20000 });
      return name;
    };

    test.describe('Lifecycle', () => {
      test('creates an anomaly in builder mode', {
        tag: ['@anomaly', '@P0', '@smoke', '@all'],
      }, async () => {
        const name = anomalyName('builder');
        await pm.anomalyDetectionPage.openAddAnomalyWizard();
        await pm.anomalyDetectionPage.fillBasicSetup(name, 'logs', testStreamName);

        await pm.anomalyDetectionPage.openConfigTab();
        await pm.anomalyDetectionPage.selectDetectionFunction('count');
        await pm.anomalyDetectionPage.setHistogramInterval(5, 'm');
        await pm.anomalyDetectionPage.setScheduleInterval(10, 'm');
        await pm.anomalyDetectionPage.setDetectionWindow(1, 'h');
        await pm.anomalyDetectionPage.setTrainingWindow(7);
        await pm.anomalyDetectionPage.selectRetrainInterval(7);
        await pm.anomalyDetectionPage.selectSensitivityTier(3);

        await pm.anomalyDetectionPage.openAlertingTab();
        await pm.anomalyDetectionPage.toggleNotifications(true);
        await pm.anomalyDetectionPage.selectDestinations([prerequisiteDestinationName]);

        await pm.anomalyDetectionPage.saveAndExpectSuccess();

        await pm.anomalyDetectionPage.navigateToAnomalyTab();
        await pm.anomalyDetectionPage.searchAnomaly(name);
        await expect(pm.anomalyDetectionPage.getRow(name)).toBeVisible();
      });

      test('creates an anomaly in SQL mode', {
        tag: ['@anomaly', '@P1', '@functional', '@all'],
      }, async () => {
        const name = anomalyName('sql');
        await pm.anomalyDetectionPage.openAddAnomalyWizard();
        await pm.anomalyDetectionPage.fillBasicSetup(name, 'logs', testStreamName);

        await pm.anomalyDetectionPage.openConfigTab();
        await pm.anomalyDetectionPage.selectQueryMode('custom_sql');
        await pm.anomalyDetectionPage.setCustomSql(
          `SELECT histogram(_timestamp, '5 minute') AS time_bucket, count(*) AS value FROM "${testStreamName}" GROUP BY time_bucket`,
        );
        await pm.anomalyDetectionPage.setHistogramInterval(5, 'm');

        await pm.anomalyDetectionPage.openAlertingTab();
        await pm.anomalyDetectionPage.toggleNotifications(false);

        await pm.anomalyDetectionPage.saveAndExpectSuccess();

        await pm.anomalyDetectionPage.navigateToAnomalyTab();
        await pm.anomalyDetectionPage.searchAnomaly(name);
        await expect(pm.anomalyDetectionPage.getRow(name)).toBeVisible();
      });

      // The only non-creation test that still builds its fixture through the
      // wizard. Its whole point is that a config SAVED BY THE FORM round-trips
      // back into the form; an API-created record would only prove "API write →
      // UI read", which is not the regression worth guarding.
      test('edit mode loads the saved configuration', {
        tag: ['@anomaly', '@P1', '@functional', '@all'],
      }, async ({ page }) => {
        const name = anomalyName('edit');
        await pm.anomalyDetectionPage.openAddAnomalyWizard();
        await pm.anomalyDetectionPage.fillBasicSetup(name, 'logs', testStreamName);
        await pm.anomalyDetectionPage.openConfigTab();
        await pm.anomalyDetectionPage.selectSensitivityTier(3);
        await pm.anomalyDetectionPage.openAlertingTab();
        await pm.anomalyDetectionPage.toggleNotifications(false);
        await pm.anomalyDetectionPage.saveAndExpectSuccess();

        await pm.anomalyDetectionPage.navigateToAnomalyTab();
        await pm.anomalyDetectionPage.searchAnomaly(name);
        await pm.anomalyDetectionPage.openEdit(name);

        // The name is readonly in edit mode, so it renders as plain text.
        await expect(pm.anomalyDetectionPage.getNameValueLocator()).toContainText(name);

        await pm.anomalyDetectionPage.openConfigTab();
        // Saved with band width 3, so the edit form must reopen on the tier controls holding that level.
        expect(await pm.anomalyDetectionPage.hasSensitivityTiers()).toBe(true);
        expect(await pm.anomalyDetectionPage.getSensitivityLevel()).toBe('3');
        expect(await pm.anomalyDetectionPage.getActiveSensitivityTier()).toBe(3);

        await pm.anomalyDetectionPage.cancel();
      });

      test('pause and resume toggle the anomaly', {
        tag: ['@anomaly', '@P1', '@functional', '@all'],
      }, async ({ page }) => {
        const name = await ownAnomaly(page, 'pause');
        const pauseBtn = pm.anomalyDetectionPage.getPauseButtonLocator(name);

        // The row starts enabled (createAnomalyViaApi hardcodes enabled: true),
        // so the two-state control offers "pause" before the first click.
        await expect(pauseBtn).toHaveAttribute('data-row-action', 'pause');

        await pm.anomalyDetectionPage.togglePause(name);
        // No success toast: the row's control reports the result. Pause must flip it to offer "resume".
        await expect(pauseBtn).toHaveAttribute('data-row-action', 'resume');

        await pm.anomalyDetectionPage.togglePause(name);
        await expect(pm.anomalyDetectionPage.getRow(name)).toBeVisible();
        // Resume must flip it back. The row's own visibility is invariant across
        // both states, so this state-flip is what proves the resume took effect.
        await expect(pauseBtn).toHaveAttribute('data-row-action', 'pause');
      });

      test('detection can be triggered from the row menu', {
        tag: ['@anomaly', '@P2', '@functional', '@all'],
      }, async ({ page }) => {
        const name = await ownAnomaly(page, 'trigger');
        await pm.anomalyDetectionPage.triggerDetection(name);
        await expect(pm.anomalyDetectionPage.getToastLocator(/detection|triggered/i)).toBeVisible();
      });

      test('triggering detection on an untrained config returns a meaningful error', {
        tag: ['@anomaly', '@P2', '@api', '@all'],
      }, async ({ page }) => {
        const name = anomalyName('apitrigger');
        const id = await createAnomalyViaApi(page, name);

        const triggered = await triggerAnomalyDetection(page, id);

        // A config created seconds ago has no trained model yet, so a detection
        // run is expected to be refused. What matters is that the refusal says
        // why — the handler funnels every non-"not found" error into a 500, so
        // an empty body here would leave the caller with nothing to act on.
        if (![200, 202].includes(triggered.status)) {
          const body = JSON.stringify(triggered.data ?? triggered.body ?? {});
          expect(
            body.length > 2,
            `detect returned ${triggered.status} with no explanation: ${body}`,
          ).toBe(true);
          testLogger.info('Detection refused on an untrained config', {
            status: triggered.status,
            body,
          });
        }

        // The history endpoint stays well-formed even when nothing has run.
        // getAnomalyHistory returns the raw {status, data} envelope and the
        // endpoint serialises a bare array, verified against a live response.
        // (The DetectionHistoryResponse {history: [...]} utoipa annotation on
        // the handler does NOT match what it actually returns.)
        const history = await getAnomalyHistory(page, id);
        expect(history.status).toBe(200);
        expect(Array.isArray(history.data)).toBe(true);
      });

      test.fixme('a completed detection run lands in history (history endpoint is a stub — src/core/src/anomaly_detection.rs:1494)', {
        tag: ['@anomaly', '@P2', '@api', '@all'],
      }, async ({ page }) => {
        test.slow();

        // The per-config history endpoint is a placeholder that always returns
        // an empty array (core get_detection_history has a TODO and returns
        // Ok(Vec::new())), so even a successful detection never lands there.
        // Un-fixme once it queries the _anomalies stream; the assertions below
        // then prove a completed run actually appears in this config's history.

        // A successful detection needs a trained model, and a model needs
        // backdated history — the shared e2e_automate stream is all stamped
        // "now" and cannot train.
        const seededStream = `anomaly_history_${randomValue}`;
        const seed = await seedAnomalyStream(page, seededStream, {
          hours: 4,
          bucketSeconds: 60,
          baseline: 10,
          spikeValue: 120,
          spikeBuckets: 4,
          spikeOffset: 70,
        });
        expect(seed.status, `seeding ${seededStream} failed: ${JSON.stringify(seed.data)}`).toBe(200);
        await waitForStream(page, seededStream);

        const name = anomalyName('apihistory');
        const id = await createAnomalyViaApi(page, name, {
          streamName: seededStream,
          histogramInterval: '1m',
        });

        const trainStarted = await triggerAnomalyTraining(page, id);
        expect([200, 202]).toContain(trainStarted.status);
        const trained = await waitForAnomalyTrained(page, id);
        expect(trained.is_trained).toBe(true);

        const detected = await triggerAnomalyDetection(page, id);
        expect(detected.status).toBe(200);

        // The assertion the title promises: the completed run must be visible
        // in this config's history. The endpoint is scoped to `id`, so a
        // non-empty array is a row for this config.
        const history = await getAnomalyHistory(page, id);
        expect(history.status).toBe(200);
        expect(Array.isArray(history.data)).toBe(true);
        expect(
          history.data.length,
          'a completed detection must leave a history entry',
        ).toBeGreaterThan(0);
      });

      test('deletes an anomaly', {
        tag: ['@anomaly', '@P0', '@smoke', '@all'],
      }, async ({ page }) => {
        const name = await ownAnomaly(page, 'delete');
        await pm.anomalyDetectionPage.deleteAnomaly(name);
        await expect(pm.anomalyDetectionPage.getRow(name)).toBeHidden();
      });
    });

    // ══════════════════════════════════════════════════════════════════════
    // Detection charts — three readings of the `_anomalies` stream
    // ══════════════════════════════════════════════════════════════════════

    test.describe('Detection charts', () => {
      test('the detail page renders all three panels behind one range picker', {
        tag: ['@anomaly', '@P1', '@functional', '@all'],
      }, async ({ page }) => {
        const name = await ownAnomaly(page, 'charts');
        await pm.anomalyDetectionPage.openDetail(name);

        await expect(pm.anomalyDetectionPage.getDetectionChartsLocator()).toBeVisible();
        await pm.anomalyDetectionPage.openDetectorInternals();
        for (const key of ['metric', 'score', 'deviation']) {
          await expect(pm.anomalyDetectionPage.getChartPanelLocator(key)).toBeVisible();
        }
      });

      test('the shared range picker drives every panel', {
        tag: ['@anomaly', '@P2', '@functional', '@all'],
      }, async ({ page }) => {
        const name = await ownAnomaly(page, 'range');
        await pm.anomalyDetectionPage.openDetail(name);
        await expect(pm.anomalyDetectionPage.getDetectionChartsLocator()).toBeVisible();
        await pm.anomalyDetectionPage.openDetectorInternals();

        // One picker for all three: separate pickers would let the panels
        // silently disagree about which window they are showing. Starting at
        // 6h (not the 1h default) so every selection is a genuine change.
        for (const range of ['6h', '24h', '1h']) {
          // Resolves only once every panel has re-queried the new window — the
          // picker's own state would still pass if the panels ignored it.
          const panelQueries = pm.anomalyDetectionPage.waitForPanelQueries(range);
          await pm.anomalyDetectionPage.selectChartRange(range);
          await expect(
            pm.anomalyDetectionPage.getChartRangeItemLocator(range),
          ).toHaveAttribute('data-state', 'on');
          await pm.anomalyDetectionPage.revealChartPanels();
          await panelQueries;
        }
      });

      test('a panel with no model data shows its unavailable state, not a broken chart', {
        tag: ['@anomaly', '@P2', '@functional', '@all'],
      }, async ({ page }) => {
        const name = await ownAnomaly(page, 'emptychart');
        await pm.anomalyDetectionPage.openDetail(name);
        await pm.anomalyDetectionPage.openDetectorInternals();

        // A freshly created anomaly has not trained, so each panel is either a
        // rendered chart or the explicit unavailable state — never neither.
        // Poll rather than count once: the panels mount asynchronously, and a
        // bare count() races the render instead of waiting for it.
        for (const key of ['metric', 'score', 'deviation']) {
          const body = pm.anomalyDetectionPage.getChartBodyLocator(key);
          const empty = pm.anomalyDetectionPage.getChartEmptyLocator(key);
          await expect
            .poll(async () => (await body.count()) + (await empty.count()), {
              timeout: 30000,
              message: `panel ${key} rendered neither a chart nor its empty state`,
            })
            .toBeGreaterThan(0);
        }
      });
    });

    // The strip's data button and the banner it leads to (P1.9). A fresh config has
    // no runs, so the endpoint links the last hour of the stream with the normal label.
    test.describe('From the anomaly page to the data', () => {
      const bannerParams = (url) =>
        [...new URL(url).searchParams.keys()].filter((k) => k === 'from_anomaly' || k.startsWith('anomaly_'));

      test('the data button opens Logs with the anomaly banner, which survives a refresh and leads back', {
        tag: ['@anomaly', '@P1', '@functional', '@all'],
      }, async ({ page }) => {
        const name = await ownAnomaly(page, 'tologs');
        await pm.anomalyDetectionPage.openDetail(name);
        await pm.anomalyDetectionPage.waitForSummaryStrip();
        await pm.anomalyDetectionPage.openDataFromSummaryStrip('/logs');

        await expect(pm.anomalyDetectionPage.getOriginBannerLocator('logs')).toBeVisible({ timeout: 20000 });
        await expect(pm.anomalyDetectionPage.getOriginBannerPartLocator('logs', 'title')).toContainText(name);
        expect(bannerParams(page.url())).toContain('from_anomaly');

        // A refresh re-reads the URL, and the Logs URL builder keeps the banner parameters.
        await page.reload();
        await expect(pm.anomalyDetectionPage.getOriginBannerLocator('logs')).toBeVisible({ timeout: 30000 });

        await pm.anomalyDetectionPage.getOriginBannerPartLocator('logs', 'back').click();
        await page.waitForURL(/\/alerts\/detail\//, { timeout: 30000 });
        await expect(pm.anomalyDetectionPage.getDetectionChartsLocator()).toBeVisible({ timeout: 20000 });
      });

      // D18: Logs opens the detector's aggregate per bucket; the banner switches to the raw rows and back.
      test('the Logs link opens the aggregate and the banner switches to raw rows and back', {
        tag: ['@anomaly', '@P1', '@functional', '@all'],
      }, async ({ page }) => {
        const name = await ownAnomaly(page, 'aggregate');
        await pm.anomalyDetectionPage.openDetail(name);
        await pm.anomalyDetectionPage.waitForSummaryStrip();
        await pm.anomalyDetectionPage.openDataFromSummaryStrip('/logs');

        const banner = pm.anomalyDetectionPage;
        await expect(banner.getOriginBannerLocator('logs')).toBeVisible({ timeout: 20000 });
        expect(banner.urlQueryParamSql('query')).toMatch(/^SELECT histogram\(_timestamp, '[^']+'\) AS time_bucket, .+ AS value/);
        const toggle = banner.getOriginBannerPartLocator('logs', 'switch-view');
        await expect(toggle).toHaveText('Show raw rows');

        await banner.switchLogsOriginView();
        expect(banner.urlQueryParamSql('query')).toMatch(/^SELECT \* FROM "/);
        await expect(toggle).toHaveText('Show aggregate', { timeout: 20000 });
        await expect(banner.getOriginBannerLocator('logs')).toBeVisible();

        // After a refresh the switch still works from the rebuilt URL.
        await page.reload();
        await expect(toggle).toHaveText('Show aggregate', { timeout: 30000 });
        await banner.switchLogsOriginView();
        expect(banner.urlQueryParamSql('query')).toMatch(/AS time_bucket/);
        await expect(toggle).toHaveText('Show raw rows', { timeout: 20000 });
      });

      test('closing the Logs banner frees its slot and drops its URL parameters', {
        tag: ['@anomaly', '@P2', '@functional', '@all'],
      }, async ({ page }) => {
        const name = await ownAnomaly(page, 'closebanner');
        await pm.anomalyDetectionPage.openDetail(name);
        await pm.anomalyDetectionPage.waitForSummaryStrip();
        await pm.anomalyDetectionPage.openDataFromSummaryStrip('/logs');

        const banner = pm.anomalyDetectionPage.getOriginBannerLocator('logs');
        await expect(banner).toBeVisible({ timeout: 20000 });
        await pm.anomalyDetectionPage.getOriginBannerPartLocator('logs', 'close').click();
        await expect(banner).toHaveCount(0);
        await expect.poll(() => bannerParams(page.url()), { timeout: 10000 }).toEqual([]);
      });

      test('the data button of a metrics detector opens Metrics with the anomaly banner', {
        tag: ['@anomaly', '@P1', '@functional', '@all'],
      }, async ({ page, request }) => {
        await seedTimeShiftMetric(request);
        const name = await ownAnomaly(page, 'tometrics', {
          streamName: TIME_SHIFT_METRIC,
          streamType: 'metrics',
        });
        await pm.anomalyDetectionPage.openDetail(name);
        await pm.anomalyDetectionPage.waitForSummaryStrip();
        await pm.anomalyDetectionPage.openDataFromSummaryStrip('/metrics');

        await expect(pm.anomalyDetectionPage.getOriginBannerLocator('metrics')).toBeVisible({ timeout: 30000 });
        await expect(pm.anomalyDetectionPage.getOriginBannerPartLocator('metrics', 'title')).toContainText(name);
        // The /metrics guard folds the editor parameters into one blob and must keep the banner's.
        expect(bannerParams(page.url())).toContain('from_anomaly');
        // AC1.4: the seeded SQL and axes run, and the line chart draws.
        await pm.metricsExplorerPage.expectChartDrawn();
      });
    });
  });

  // ════════════════════════════════════════════════════════════════════════
  // End to end: a seeded spike is trained on, detected, alerted and charted.
  //
  // The only test that exercises the feature's actual purpose. Everything else
  // stops at "the config saved"; this one proves the model fires. Training
  // needs history, so the stream is seeded with backdated buckets — the shared
  // e2e_automate stream is all stamped "now" and cannot train a model.
  // ════════════════════════════════════════════════════════════════════════

  test.describe('End to end detection', () => {
    // A receiver the test owns, so delivery is proved from the wire rather than
    // inferred. Mirrors alerts-content-templates.spec.js. Needs the backend to
    // reach 127.0.0.1 of this runner AND loopback allowlisted
    // (ZO_SSRF_ALLOW_LOOPBACK) — true in CI, false against a remote env, where
    // the destination create is refused and the delivery check stands down.
    let receiver;
    let receiverPort;
    let received;

    test.beforeAll(async () => {
      received = [];
      receiver = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          received.push({ url: req.url, body });
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('ok');
        });
      });
      await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
      receiverPort = receiver.address().port;
      testLogger.info('Started in-test HTTP receiver', { receiverPort });
    });

    test.afterAll(async () => {
      if (receiver) await new Promise((resolve) => receiver.close(resolve));
    });


    const firingName = anomalyName('fire');
    const seededStream = `anomaly_e2e_${randomValue}`;

    test('a seeded spike is detected, alerted on, and charted', {
      tag: ['@anomaly', '@P0', '@smoke', '@e2e', '@all'],
    }, async ({ page }) => {
      test.slow();

      // 4 hours of 1-minute buckets at a flat baseline, with a 120-count spike.
      // Four hours because CI drops anything backdated further
      // (ZO_INGEST_ALLOWED_UPTO), 1-minute because the model needs 100+ points.
      //
      // spikeOffset keeps the spike clear of the held-out calibration tail. The
      // trainer fits the percentile bar on the newest quarter of the training
      // window (compute_threshold_held_out), so a spike sitting in that tail
      // raises the very bar it is judged against and can never clear it —
      // measured: at ~240 windows a 12x spike flags 4/4 at bucket 100 and 0/4
      // at bucket 200+, where the split falls at 180. 70m back clears the split
      // by 11 buckets; the detection window below is widened to 2h to match.
      const seed = await seedAnomalyStream(page, seededStream, {
        hours: 4,
        bucketSeconds: 60,
        baseline: 10,
        spikeValue: 120,
        spikeBuckets: 4,
        spikeOffset: 70,
      });
      expect(seed.status, `seeding ${seededStream} failed: ${JSON.stringify(seed.data)}`).toBe(200);
      await waitForStream(page, seededStream);

      // Aim a destination at the in-test receiver BEFORE the wizard mounts: it
      // fetches destinations once, on mount, so one created later is missing
      // from the picker and refreshing it is a race. The SSRF guard refuses a
      // private ip unless loopback is allowlisted, so where it is not, fall
      // back to the shared destination and leave delivery unasserted.
      received.length = 0;
      const sinkName = `e2e_anomaly_sink_${randomValue}`;
      const sink = await createMockDestination(page, sinkName, prerequisiteTemplateName, {
        url: `http://127.0.0.1:${receiverPort}/anomaly`,
      });
      const deliveryAssertable = sink.status === 200;
      if (!deliveryAssertable) {
        testLogger.warn(
          'DELIVERY NOT ASSERTED — the loopback destination was refused, so the only ' +
            'proof an alert left the process is skipped for this run',
          { status: sink.status, body: JSON.stringify(sink.data) },
        );
      }
      // The app caches its stream list from page load, which happened before
      // the seed — without a reload the new stream is absent from the picker
      // even though the API already lists it.
      await page.reload();
      await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});

      await pm.anomalyDetectionPage.navigateToAnomalyTab();
      await pm.anomalyDetectionPage.openAddAnomalyWizard();
      await pm.anomalyDetectionPage.fillBasicSetup(firingName, 'logs', seededStream);

      await pm.anomalyDetectionPage.openConfigTab();
      await pm.anomalyDetectionPage.selectDetectionFunction('count');
      // Resolution matches the seeded bucket width — at 5m the 1m buckets
      // collapse and the model sees a fifth of the points.
      await pm.anomalyDetectionPage.setHistogramInterval(1, 'm');
      await pm.anomalyDetectionPage.setScheduleInterval(10, 'm');
      // 2h, not 1h: the spike sits ~70m back to stay out of the calibration tail,
      // so a 1h look-back would cap the query short of it.
      await pm.anomalyDetectionPage.setDetectionWindow(2, 'h');
      await pm.anomalyDetectionPage.setTrainingWindow(1);
      await pm.anomalyDetectionPage.selectSensitivityTier(2.5);

      await pm.anomalyDetectionPage.openAlertingTab();
      await pm.anomalyDetectionPage.toggleNotifications(true);
      await pm.anomalyDetectionPage.selectDestinations([
        deliveryAssertable ? sinkName : prerequisiteDestinationName,
      ]);
      await pm.anomalyDetectionPage.saveAndExpectSuccess();

      const configs = await listAnomalyDetections(page);
      const created = configs.find((c) => c.name === firingName);
      expect(created, `${firingName} should be listed by the API`).toBeTruthy();
      const id = created.anomaly_id || created.id;

      // The notification is sent inline by the detection run, gated on
      // `anomaly_count > 0 && alert_enabled`. If the wizard failed to persist
      // either of these, detection still "succeeds" and no alert is ever sent —
      // a silent hole this suite would otherwise not notice.
      expect(created.alert_enabled, 'alert_enabled must persist from the wizard').toBe(true);
      expect(created.alert_destinations).toContain(
        deliveryAssertable ? sinkName : prerequisiteDestinationName,
      );

      // Training and detection have no UI trigger that reports completion, so
      // they are driven through the API; the assertions below are on the result.
      const trainStarted = await triggerAnomalyTraining(page, id);
      expect([200, 202]).toContain(trainStarted.status);
      const trained = await waitForAnomalyTrained(page, id);
      expect(trained.is_trained).toBe(true);

      const detected = await triggerAnomalyDetection(page, id);
      expect(
        detected.status,
        `detection failed: ${JSON.stringify(detected.data)}`,
      ).toBe(200);

      // A scheduler tick right after save can score the window before this manual run, so the spike is read from _anomalies, which every run writes.
      let scoredPoints = [];
      await expect
        .poll(
          async () => {
            scoredPoints = await searchSql(
              page,
              `SELECT actual_value, is_anomaly, score, threshold_value FROM "_anomalies" ` +
                `WHERE anomaly_id = '${id}'`,
            );
            // A run's rows can become searchable piecemeal, so wait for the spike row itself.
            return scoredPoints.filter((a) => a.is_anomaly === true && a.actual_value === 120).length;
          },
          {
            timeout: 60000,
            message: `no flagged spike row in _anomalies for ${id} after detection (manual run scored ${detected.data.points_scored})`,
          },
        )
        .toBeGreaterThan(0);
      const flaggedPoints = scoredPoints.filter((a) => a.is_anomaly === true);

      // The spike must be found, and found as the worst point — a run that
      // flags only baseline noise would otherwise look like a pass.
      expect(flaggedPoints.length, `none of the ${scoredPoints.length} scored points for ${id} was flagged`).toBeGreaterThan(0);
      const worst = Math.max(...flaggedPoints.map((a) => a.actual_value));
      expect(worst).toBe(120);
      const spike = flaggedPoints.find((a) => a.actual_value === 120);
      expect(spike.is_anomaly).toBe(true);
      expect(spike.score).toBeGreaterThan(spike.threshold_value);

      // Each detection run writes one row per scored bucket to _anomalies,
      // which is the only source the detail-page charts read.
      await pm.anomalyDetectionPage.navigateToAnomalyTab();
      await pm.anomalyDetectionPage.searchAnomaly(firingName);
      await pm.anomalyDetectionPage.openDetail(firingName);
      await expect(pm.anomalyDetectionPage.getDetectionChartsLocator()).toBeVisible();
      await pm.anomalyDetectionPage.openDetectorInternals();
      for (const key of ['metric', 'score', 'deviation']) {
        await expect(pm.anomalyDetectionPage.getChartPanelLocator(key)).toBeVisible();
      }

      // The flagged overlay must sit exactly ON the metric it marks. The
      // renderer colours a series, not a segment, so the flagged buckets are a
      // second null-gapped line — and taking max(actual_value) over the flagged
      // ROWS instead of the bucket reads a different row wherever a bucket holds
      // both a flagged and an unflagged point, drawing the overlay BELOW the
      // metric. The SQL shape is unit-tested; this checks the values it returns.
      const chartRows = await searchSql(
        page,
        `SELECT histogram(_timestamp, '5m') AS zo_sql_key, ` +
          `max(actual_value) AS zo_sql_num, ` +
          `CASE WHEN max(CASE WHEN is_anomaly THEN 1 ELSE 0 END) = 1 ` +
          `THEN max(actual_value) END AS anomaly_value ` +
          `FROM "_anomalies" WHERE anomaly_id = '${id}' ` +
          `GROUP BY zo_sql_key ORDER BY zo_sql_key`,
      );
      const flagged = chartRows.filter((r) => r.anomaly_value !== null && r.anomaly_value !== undefined);
      expect(flagged.length, 'the charted series must flag at least one bucket').toBeGreaterThan(0);
      for (const row of flagged) {
        expect(
          row.anomaly_value,
          `overlay ${row.anomaly_value} must equal the metric ${row.zo_sql_num} at ${row.zo_sql_key}`,
        ).toBe(row.zo_sql_num);
      }
      expect(Math.max(...flagged.map((r) => r.anomaly_value))).toBe(120);

      // Delivery. The notification is sent inline by the detection run, so a
      // regression that stops it would pass every assertion above. Asserting it
      // from the wire is the only way to know it actually left the process.
      if (deliveryAssertable) {
        await expect
          .poll(() => received.length, {
            timeout: 60000,
            message: `no webhook delivered to the in-test receiver for ${firingName}`,
          })
          .toBeGreaterThan(0);
        const delivered = received.map((r) => r.body).join('\n');
        expect(delivered, 'the payload must name the anomaly that fired').toContain(firingName);
      } else {
        testLogger.warn(
          'DELIVERY NOT ASSERTED — the backend cannot reach this runner; detection and ' +
            'charts are proven but the notification path is not',
        );
      }
    });
  });

  // ════════════════════════════════════════════════════════════════════════
  // Budget mode — the delivered-alert-per-day cap (edit-only sensitivity).
  //
  // `sensitivity_mode` derives from `alert_budget_per_day` presence, and there
  // is no UI toggle that enters budget mode, so a budget config is only
  // reachable by editing one that already carries a budget — seeded through the
  // API. These tests only READ config; they never run detection.
  // ════════════════════════════════════════════════════════════════════════

  test.describe('Budget mode (edit-only sensitivity)', () => {
    test.describe.configure({ mode: 'parallel' });

    // Same own-record pattern as the lifecycle block: create through the API
    // (the wizard cannot enter budget mode), settle, reload (the list is
    // fetched once on tab mount), then edit. Omitting budgetPerDay seeds a
    // plain percentile config instead, for the no-budget regression guard.
    const ownConfig = async (page, suffix, budgetPerDay) => {
      const name = anomalyName(suffix);
      await createAnomalyViaApi(page, name, { alert_budget_per_day: budgetPerDay });
      await waitForAnomalyListed(page, name);
      await page.reload();
      await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
      await pm.anomalyDetectionPage.navigateToAnomalyTab();
      await pm.anomalyDetectionPage.searchAnomaly(name);
      await expect(
        pm.anomalyDetectionPage.getRow(name),
        `${name} was created via the API but never appeared in the list`,
      ).toBeVisible({ timeout: 20000 });
      return name;
    };

    test('budget controls replace the band-width tier when a config carries a budget', {
      tag: ['@anomaly', '@P0', '@smoke', '@all'],
    }, async ({ page }) => {
      const name = await ownConfig(page, 'budget', 4);
      await pm.anomalyDetectionPage.openEdit(name);
      await pm.anomalyDetectionPage.openConfigTab();

      await expect(pm.anomalyDetectionPage.getBudgetTiersLocator()).toBeVisible();
      expect(await pm.anomalyDetectionPage.getBudgetCount()).toBe('4');
      expect(await pm.anomalyDetectionPage.getBudgetPeriod()).toBe('day');
      await expect(pm.anomalyDetectionPage.getSensitivityTierLocator()).toBeHidden();

      await pm.anomalyDetectionPage.cancel();
    });

    test('a budget tier preset fans out into count and period', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async ({ page }) => {
      const name = await ownConfig(page, 'tiers', 4);
      await pm.anomalyDetectionPage.openEdit(name);
      await pm.anomalyDetectionPage.openConfigTab();

      for (const [tier, count, period] of [['1_week', '1', 'week'], ['1_day', '1', 'day'], ['4_day', '4', 'day']]) {
        await pm.anomalyDetectionPage.selectBudgetTier(tier);
        expect(await pm.anomalyDetectionPage.getBudgetCount()).toBe(count);
        expect(await pm.anomalyDetectionPage.getBudgetPeriod()).toBe(period);
        expect(await pm.anomalyDetectionPage.getActiveBudgetTier()).toBe(tier);
      }

      await pm.anomalyDetectionPage.cancel();
    });

    test('a sub-1/day stored budget surfaces as alerts per week', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async ({ page }) => {
      const name = await ownConfig(page, 'subdaily', 0.5);
      await pm.anomalyDetectionPage.openEdit(name);
      await pm.anomalyDetectionPage.openConfigTab();

      expect(await pm.anomalyDetectionPage.getBudgetCount()).toBe('3.5');
      expect(await pm.anomalyDetectionPage.getBudgetPeriod()).toBe('week');

      await pm.anomalyDetectionPage.cancel();
    });

    test('an invalid budget count blocks save with the budget-range message', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async ({ page }) => {
      const name = await ownConfig(page, 'invalid', 4);
      await pm.anomalyDetectionPage.openEdit(name);
      await pm.anomalyDetectionPage.openConfigTab();

      await pm.anomalyDetectionPage.setBudgetCount(0);
      await pm.anomalyDetectionPage.save();

      await expect(pm.anomalyDetectionPage.getSensitivityErrorLocator()).toBeVisible();

      await pm.anomalyDetectionPage.cancel();
    });

    test('the budget hint names the cap and is suppressed on invalid input', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async ({ page }) => {
      const name = await ownConfig(page, 'hint', 4);
      await pm.anomalyDetectionPage.openEdit(name);
      await pm.anomalyDetectionPage.openConfigTab();

      const hint = pm.anomalyDetectionPage.getSensitivityHintLocator();
      await expect(hint).toBeVisible();
      await expect(hint).toContainText('4');

      await pm.anomalyDetectionPage.setBudgetCount(0);
      await expect(hint).toBeHidden();

      await pm.anomalyDetectionPage.cancel();
    });

    test('saving a budget config persists alert_budget_per_day', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async ({ page }) => {
      // Seeded at 1 so the save must change it — a no-op save leaves 1 and fails.
      const name = await ownConfig(page, 'persist', 1);
      await pm.anomalyDetectionPage.openEdit(name);
      await pm.anomalyDetectionPage.openConfigTab();

      await pm.anomalyDetectionPage.selectBudgetTier('4_day');
      await pm.anomalyDetectionPage.saveAndExpectSuccess();

      const configs = await listAnomalyDetections(page);
      const saved = configs.find((c) => c.name === name);
      expect(saved, `${name} should still be listed after save`).toBeTruthy();
      // The budget save payload sends the per-day cap, not the percentile; the
      // persisted cap is the observable proof.
      expect(saved.alert_budget_per_day).toBe(4);
    });

    test('a config without a budget renders the band-width tier at Auto, never the trained k', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async ({ page }) => {
      const name = await ownConfig(page, 'nobudget');
      await pm.anomalyDetectionPage.openEdit(name);
      await pm.anomalyDetectionPage.openConfigTab();

      await expect(pm.anomalyDetectionPage.getSensitivityTierLocator()).toBeVisible();
      await expect(pm.anomalyDetectionPage.getBudgetTiersLocator()).toBeHidden();
      // No band_width on an API-created config: Auto, so an untouched save cannot pin band_k.
      expect(await pm.anomalyDetectionPage.getActiveSensitivityTier()).toBe('auto');
      await expect(pm.anomalyDetectionPage.getSensitivityAutoLevelLocator()).toBeVisible();
      await expect(pm.anomalyDetectionPage.getSensitivityLevelLocator()).toBeHidden();

      await pm.anomalyDetectionPage.cancel();
    });

    test('an off-tier budget count is accepted with no tier selected', {
      tag: ['@anomaly', '@P2', '@functional', '@all'],
    }, async ({ page }) => {
      const name = await ownConfig(page, 'offtier', 4);
      await pm.anomalyDetectionPage.openEdit(name);
      await pm.anomalyDetectionPage.openConfigTab();

      await pm.anomalyDetectionPage.setBudgetCount(3);
      await expect(pm.anomalyDetectionPage.getSensitivityErrorLocator()).toBeHidden();
      expect(await pm.anomalyDetectionPage.getActiveBudgetTier()).toBeNull();
      await expect(pm.anomalyDetectionPage.getSensitivityHintLocator()).toContainText('3');

      await pm.anomalyDetectionPage.cancel();
    });

    test('budget mode notes when notifications have no destination', {
      tag: ['@anomaly', '@P2', '@functional', '@all'],
    }, async ({ page }) => {
      const name = await ownConfig(page, 'destreq', 4);
      await pm.anomalyDetectionPage.openEdit(name);
      await pm.anomalyDetectionPage.openAlertingTab();
      await pm.anomalyDetectionPage.toggleNotifications(true);

      await expect(pm.anomalyDetectionPage.getDestinationNoteLocator()).toBeVisible();

      await pm.anomalyDetectionPage.cancel();
    });

    test('a per-day budget of exactly 1 stays in day units', {
      tag: ['@anomaly', '@P2', '@functional', '@all'],
    }, async ({ page }) => {
      const name = await ownConfig(page, 'boundary', 1);
      await pm.anomalyDetectionPage.openEdit(name);
      await pm.anomalyDetectionPage.openConfigTab();

      expect(await pm.anomalyDetectionPage.getBudgetCount()).toBe('1');
      expect(await pm.anomalyDetectionPage.getBudgetPeriod()).toBe('day');

      await pm.anomalyDetectionPage.cancel();
    });

    test('budget mode does not render the band-width level control', {
      tag: ['@anomaly', '@P1', '@functional', '@all'],
    }, async ({ page }) => {
      const name = await ownConfig(page, 'budgetinfo', 4);
      await pm.anomalyDetectionPage.openEdit(name);
      await pm.anomalyDetectionPage.openConfigTab();

      // The server rejects band_width beside a budget, so the level control belongs to band mode only.
      await expect(pm.anomalyDetectionPage.getBudgetTiersLocator()).toBeVisible();
      await expect(pm.anomalyDetectionPage.getSensitivityLevelLocator()).toBeHidden();

      await pm.anomalyDetectionPage.cancel();
    });
  });

  // ════════════════════════════════════════════════════════════════════════
  // Look-back window floor — detection window must be at least
  // Check Every (schedule) + one Detection Resolution (histogram).
  //
  // Only the cases that cross the client/server boundary live here: the floor
  // arithmetic, the hint text and the legacy-row grandfathering are already
  // pinned by web/src/components/anomaly_detection/steps/AnomalyDetectionConfig.spec.ts
  // ("look back window floor" and "client grandfathering of legacy rows"), which
  // mounts the same component. Re-asserting them in a browser buys nothing.
  // ════════════════════════════════════════════════════════════════════════

  test.describe('Look-back window floor', () => {
    test.describe.configure({ mode: 'parallel' });

    test.beforeEach(async () => {
      await pm.anomalyDetectionPage.openAddAnomalyWizard();
      await pm.anomalyDetectionPage.fillBasicSetup(anomalyName('window'), 'logs', testStreamName);
      await pm.anomalyDetectionPage.openConfigTab();
    });

    // The boundary test saves successfully (wizard closes), so cancel only when
    // the wizard is still open rather than failing on a missing cancel button.
    test.afterEach(async () => {
      if (await pm.anomalyDetectionPage.getSaveBtnLocator().isVisible()) {
        await pm.anomalyDetectionPage.cancel();
      }
    });

    test('a detection window below the floor blocks save and names the minimum', {
      tag: ['@anomaly', '@anomaly-detection-lookback-window', '@P0', '@smoke', '@all'],
    }, async () => {
      await pm.anomalyDetectionPage.setHistogramInterval(5, 'm');
      await pm.anomalyDetectionPage.setScheduleInterval(1, 'h');
      // 3600s is under the 1h 5m floor (schedule + histogram).
      await pm.anomalyDetectionPage.setDetectionWindow(1, 'h');
      await pm.anomalyDetectionPage.save();

      const error = pm.anomalyDetectionPage.getDetectionWindowErrorLocator();
      await expect(error).toBeVisible();
      // en-US alerts.anomaly.lookBackWindowFloor, reworded in 48e220f385.
      await expect(error).toContainText('Look back over 1h 5m at least');
      // Rejected save keeps the wizard open — it did not create a config.
      await expect(pm.anomalyDetectionPage.getSaveBtnLocator()).toBeVisible();
    });

    test('a new config defaults the detection window to 30 minutes', {
      tag: ['@anomaly', '@anomaly-detection-lookback-window', '@P1', '@functional', '@all'],
    }, async () => {
      // 48e220f385: anomalySchedule() in utils/alerts/alertIntents.ts, 2 × (5m check + 5m bucket) + 10m = 30m.
      expect(await pm.anomalyDetectionPage.getDetectionWindowValue()).toBe('30');
      expect(await pm.anomalyDetectionPage.getDetectionWindowUnit()).toBe('m');
    });

    test('a window exactly at the floor is accepted', {
      tag: ['@anomaly', '@anomaly-detection-lookback-window', '@P2', '@functional', '@all'],
    }, async () => {
      await pm.anomalyDetectionPage.setHistogramInterval(5, 'm');
      await pm.anomalyDetectionPage.setScheduleInterval(1, 'h'); // floor 1h 5m
      await pm.anomalyDetectionPage.setDetectionWindow(65, 'm'); // 3900s, exactly the floor

      // Save must proceed: the boundary is valid, so a rejection here is the
      // off-by-one regression the strict `<` comparison exists to prevent.
      await pm.anomalyDetectionPage.openAlertingTab();
      await pm.anomalyDetectionPage.toggleNotifications(false);
      await pm.anomalyDetectionPage.saveAndExpectSuccess();
    });
  });

  test.afterAll(async ({ browser }) => {
    if (
      !process.env.ZO_BASE_URL ||
      !process.env.ZO_ROOT_USER_EMAIL ||
      !process.env.ZO_ROOT_USER_PASSWORD ||
      !process.env.ORGNAME
    ) {
      testLogger.warn('Skipping cleanup - missing environment variables');
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      // page.evaluate() can only fetch once the page is on the app origin.
      await page.goto(process.env.ZO_BASE_URL);
      await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
      const cleanupPm = new PageManager(page);
      // Scope to THIS worker's run id. afterAll fires once per worker, and the
      // config runs 5 of them, so deleting by the shared "E2E_Anomaly" prefix
      // lets a worker finishing early wipe another worker's fixtures mid-test.
      await cleanupPm.anomalyDetectionPage.cleanupTestAnomalies(randomValue);
      // Destination last: it cannot be removed while an anomaly still points at
      // it. Left uncleaned these accumulate every run, and a long destination
      // list is what makes the virtualized picker drop options out of the DOM.
      await deleteDestination(page, prerequisiteDestinationName);
      // Template after the destination that references it. Both are named per
      // worker, so this only ever removes what this run created.
      await deleteTemplate(page, prerequisiteTemplateName);
      // Seeded streams are per-worker-unique and cleanup.spec.js has no anomaly_ sweep, so delete them here or they accumulate every run.
      await cleanupPm.apiCleanup.deleteStream(`anomaly_autolevel_${randomValue}`, 'logs').catch(() => {});
      await cleanupPm.apiCleanup.deleteStream(`anomaly_e2e_${randomValue}`, 'logs').catch(() => {});
    } catch (error) {
      testLogger.warn('Cleanup failed', { error: error.message });
    } finally {
      await context.close();
    }
  });
});
