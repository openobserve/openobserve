const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const PageManager = require('../../pages/page-manager.js');
const testLogger = require('../utils/test-logger.js');
const { getOrgIdentifier } = require('../utils/cloud-auth.js');
const {
  MANIFEST_GLOB,
  FILE_GLOB,
  makeEntry,
  makeEntries,
  buildManifest,
  buildAlertFile,
  routeLibrary,
} = require('../fixtures/alertLibraryFixture.js');

// Combined-journey e2e for the Alert Library. The manifest + alert files are
// mocked (deterministic readiness / bulk counts / states); install hits the
// real alert API and is verified by reading the created alert back. Selectors
// and element assertions live in alertLibraryPage — never inline here.
test.describe('Alert Library', () => {
  let pm;
  let lib;
  let readyStream;
  let missingStream;
  let entries;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    pm = new PageManager(page);
    lib = pm.alertLibraryPage;

    const rand = pm.alertsPage.generateRandomString().toLowerCase();
    readyStream = `pw_lib_ready_${rand}`.toLowerCase();
    missingStream = `pw_lib_absent_${rand}`.toLowerCase(); // never created → "missing"

    // A stream with data → its cards read "ready" / fresh.
    await pm.commonActions.initializeAlertTestStream(readyStream);
    await pm.commonActions.queryStream(readyStream).catch(() => {}); // let it become searchable

    // All installable names share the pw_lib_ prefix so cleanup.spec.js sweeps
    // the alerts they create (see apiCleanup alertPrefixes).
    const ready = makeEntry(1, {
      name: `pw_lib_ready_${rand}`, title: 'PW Ready Alert', severity: 'critical',
      pack: 'observability', category: 'ready-signals', stream: readyStream,
      required_streams: [readyStream],
    });
    const missing = makeEntry(2, {
      name: `pw_lib_missing_${rand}`, title: 'PW Missing Alert', severity: 'info',
      pack: 'observability', category: 'absent-signals', stream: missingStream,
      required_streams: [missingStream],
    });
    // Manifest entry is well-formed (readiness passes, stream is "ready"), but
    // the FILE served for it is malformed: stream_type is blank. The manifest
    // schema requires stream_type (assertManifestEntries), but the per-alert
    // FILE body only has to be a bare object (assertAlertFile) — so a
    // corrupted/hand-edited library file can reach the drawer with no usable
    // stream info. Regression for the production 400: PreviewAlert used to
    // fire /result_schema with an empty stream_type anyway.
    const malformed = makeEntry(3, {
      name: `pw_lib_malformed_${rand}`, title: 'PW Malformed Alert', severity: 'warning',
      pack: 'observability', category: 'malformed-signals', stream: readyStream,
      required_streams: [readyStream],
    });
    const bulk = makeEntries(51, {
      namePrefix: `pw_lib_bulk_${rand}`, pack: 'infrastructure', category: 'bulk-signals',
      severity: 'warning', stream: readyStream, required_streams: [readyStream],
    });
    // Appended, not inserted — other tests in this file index into `entries`
    // by position (ready=0, missing=1, bulk=2..) and must keep seeing those.
    entries = [ready, missing, ...bulk, malformed];

    await routeLibrary(page, {
      manifest: buildManifest(entries),
      entries,
      fileFor: (entry) =>
        entry.id === malformed.id
          ? { ...buildAlertFile(entry), stream_type: '', stream_name: '' }
          : buildAlertFile(entry),
    });
  });

  test('browse, filter, preview and install a single curated alert', async () => {
    const ready = entries[0];
    const missing = entries[1];

    // Gallery renders from the mocked manifest, opening on "Ready to use".
    await lib.openViaUrl();
    await lib.expectGalleryVisible();
    await lib.expectReadyFacetActive();
    await lib.expectCardVisible(ready.id);
    await lib.expectCardAbsent(missing.id);
    await lib.filterAll();

    // Readiness: missing card shows the "not ingested" chip, ready card doesn't.
    await lib.expectCardNeedsData(missing.id);
    await lib.expectCardReady(ready.id);

    // Readiness filter (stat strip) narrows to not-ready, then back.
    await lib.filterNeedsData();
    await lib.expectCardVisible(missing.id);
    await lib.expectCardAbsent(ready.id);
    await lib.filterAll();

    // Search narrows to the ready alert by title.
    await lib.search('PW Ready');
    await lib.expectCardVisible(ready.id);

    // Drawer: opens, lazy-loads the (mocked) file, shows preview + install.
    await lib.openCard(ready.id);
    await lib.expectDrawerPreviewVisible();

    // Install wizard: folder(default) → tune → add. No destination, no checklist.
    await lib.installFromDrawer();
    await lib.expectFolderStep();
    await lib.expectNoDestinationAsked();
    await lib.next(); // → tune
    await lib.expectTuneStep();
    await lib.enableTune();
    await lib.setFrequency(15);
    await lib.setSilence(20);
    await lib.next(); // → add
    await lib.expectReviewStep();
    await lib.expectNoDestinationAsked();
    await lib.run();
    await lib.waitResult(ready.id, 'installed');
    await lib.done();

    // Verify via API the transformations the UI never shows.
    const created = await lib.getInstalledAlert(ready.name);
    expect(created, 'installed alert should be readable via API').toBeTruthy();
    // I2 the author's destinations (o2_to_slack) are cleared, none added
    expect(created.destinations).toEqual([]);
    // I3 provenance stamped
    expect(JSON.stringify(created.tags || [])).toContain(`pack:${ready.pack}`);
    expect(created.context_attributes?.library_id).toBe(ready.id);
    expect(created.context_attributes?.library_hash).toBe(ready.content_hash);
    // I4 severity critical → priority 1 (integer on the wire)
    expect(created.priority).toBe(1);
    // I5 owner is the installing user
    expect(typeof created.owner === 'string' && created.owner.length).toBeTruthy();
    // I7 tuning applied
    expect(created.trigger_condition?.frequency).toBe(15);
    expect(created.trigger_condition?.silence).toBe(20);
  });

  test('a card adds its alert directly, through Folder, Tune and Add', async () => {
    const ready = entries[0];

    await lib.openViaUrl();
    await lib.expectCardActions(ready.id);
    await lib.addFromCard(ready.id);
    await lib.expectFolderStep();
    await lib.next(); // → tune
    await lib.next(); // → add
    await lib.run();
    await lib.waitResult(ready.id, 'installed');
    await lib.done();

    const created = await lib.getInstalledAlert(ready.name);
    expect(created, 'installed alert should be readable via API').toBeTruthy();
    expect(created.destinations).toEqual([]);
  });

  test('bulk select via select-all-in-view triggers the >50 large-batch guard', async () => {
    await lib.openViaUrl();
    await lib.filterAll();

    // Select every card in view (1 ready + 1 missing + 51 bulk + 1 malformed = 54 > 50).
    await lib.selectAllInViewToggle();
    expect(await lib.selectedCountInBar()).toBeGreaterThan(50);

    await lib.addSelected();
    await lib.next(); // tune
    await lib.next(); // add

    // Guard: confirm checkbox present, Run disabled until it is ticked.
    await lib.expectLargeConfirmVisible();
    await lib.expectRunDisabled();
    await lib.confirmLargeBatch();
    await lib.expectRunEnabled();
  });

  test('readiness surfaces on the card and in the drawer (fresh vs missing)', async () => {
    const ready = entries[0];
    const missing = entries[1];

    await lib.openViaUrl();
    await lib.filterAll();

    // Card: missing → "not ingested" chip; fresh → none.
    await lib.expectCardNeedsData(missing.id);
    await lib.expectCardReady(ready.id);

    // Drawer: missing → availability warning banner; fresh → preview renders.
    await lib.openCard(missing.id);
    await lib.expectDrawerNeedsData();
    await lib.expectDrawerAvailability();
    await lib.closeDrawer();

    // The ready card's drawer renders the preview. (Its exact availability
    // sub-state — fresh vs stale — depends on stream-stats propagation timing,
    // which is covered deterministically by the useAlertLibrary unit tests.)
    await lib.openCard(ready.id);
    await lib.expectDrawerPreviewVisible();
  });

  // Regression: a library file with a blank stream_type/stream_name used to
  // reach PreviewAlert, which fired /result_schema anyway — a 400 captured by
  // RUM as "Failed to fetch query schema", 62 hits in production across
  // /web/alerts?action=add on both prod and eu1cloud. PreviewAlert.refreshData
  // now skips the schema request until the form actually has a stream.
  test('previewing a library file with no stream info does not fire a malformed schema request', async ({ page }) => {
    const malformed = entries[entries.length - 1];

    const schemaRequests = [];
    page.on('request', (req) => {
      if (req.url().includes('/result_schema')) schemaRequests.push(req.url());
    });
    const consoleErrors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => consoleErrors.push(err.message));

    await lib.openViaUrl();
    await lib.openCard(malformed.id);
    // Give the (would-be) schema fetch a beat to fire before asserting its absence.
    await page.waitForTimeout(1500);

    expect(schemaRequests, `Unexpected /result_schema calls: ${JSON.stringify(schemaRequests)}`)
      .toHaveLength(0);
    const schemaErrors = consoleErrors.filter((e) => /Failed to fetch query schema/.test(e));
    expect(schemaErrors, `Unexpected schema-fetch console errors: ${JSON.stringify(schemaErrors)}`)
      .toHaveLength(0);
  });

  test('a broken manifest shows a recovery state, not an empty gallery', async ({ page }) => {
    const badManifests = [
      { label: 'http 500', status: 500, body: '{}' },
      { label: 'unsupported version', status: 200,
        body: JSON.stringify({ format_version: '2.0', alert_count: 0, packs: [], alerts: [] }) },
      { label: 'malformed / not JSON', status: 200, body: '<Error>not json</Error>' },
    ];

    for (const [i, m] of badManifests.entries()) {
      await page.unroute(MANIFEST_GLOB);
      await page.route(MANIFEST_GLOB, (route) =>
        route.fulfill({ status: m.status, contentType: 'application/json', body: m.body }),
      );
      if (i === 0) await lib.openViaUrl();
      else await page.reload();
      // Distinct error surface with a retry, never a silent empty catalog.
      await lib.expectErrorState(m.label);
      await lib.expectRailAbsent();
    }

    // B3: a valid-but-empty manifest is its OWN state, not an error.
    await page.unroute(MANIFEST_GLOB);
    await page.route(MANIFEST_GLOB, (route) =>
      route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ format_version: '1.0', alert_count: 0, packs: [], alerts: [] }),
      }),
    );
    await page.reload();
    await lib.expectEmptyCatalog();
    await lib.expectRailAbsent();

    // B7: restoring a good manifest and hitting Retry recovers the gallery.
    await page.unroute(MANIFEST_GLOB);
    await page.route(MANIFEST_GLOB, (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(buildManifest(entries)) }),
    );
    await lib.clickEmptyCatalogRetry();
    await lib.expectGalleryVisible();
    await lib.expectRailVisible();
  });

  test('selecting a card does not move the grid', async () => {
    await lib.openViaUrl();
    await lib.expectCardVisible(entries[0].id);
    const before = await lib.gridBox();

    await lib.selectCard(entries[0].id);
    await lib.expectSelectionBarVisible();
    const after = await lib.gridBox();
    expect({ x: after.x, y: after.y, width: after.width })
      .toEqual({ x: before.x, y: before.y, width: before.width });
  });

  test('the search field stays usable on a 390px screen', async ({ page }) => {
    const buildType = await lib.detectBuildType();
    test.skip(buildType === 'opensource', 'The type toggle needs anomaly alerts, which are hidden on an OSS build');

    const ready = entries[0];
    const other = entries[2];
    const anomaly = makeEntry(4, {
      name: `${ready.name}_anom`, title: 'PW Anomaly Alert', pack: 'observability',
      category: 'anomaly-signals', stream: readyStream, required_streams: [readyStream],
    });
    await page.unroute(MANIFEST_GLOB);
    await page.unroute(FILE_GLOB);
    await routeLibrary(page, {
      manifest: {
        ...buildManifest([ready, other]),
        format_version: '1.1.0',
        anomaly_alert_count: 1,
        anomaly_alerts: [anomaly],
      },
      entries: [ready, other, anomaly],
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await lib.openViaUrl();
    await lib.expectCardVisible(ready.id);
    test.skip(!(await lib.isAlertTypeToggleVisible()), 'The type toggle is hidden when anomaly detection is disabled');
    expect(await lib.searchWidth()).toBeGreaterThanOrEqual(160);

    await lib.search('PW Ready');
    await lib.expectCardVisible(ready.id);
    await lib.expectCardAbsent(other.id);
  });

  test('Customize opens the alert editor prefilled from the library file', async ({ page }) => {
    const ready = entries[0];

    await lib.openViaUrl();
    await lib.openCard(ready.id);
    await lib.customizeFromDrawer();

    // Customize hands the alert to the full editor via the library prefill
    // (route "addAlert" with ?prefill=library) — not a customizeFailed toast.
    await expect(page).toHaveURL(/prefill=library/, { timeout: 15000 });
  });

  test('Customize on a card opens the editor without opening the drawer', async ({ page }) => {
    const ready = entries[0];

    await lib.openViaUrl();
    await lib.customizeFromCard(ready.id);
    await expect(page).toHaveURL(/prefill=library/, { timeout: 15000 });
    await lib.expectEditorAlertName(ready.name);
  });

  test('Customize on a card whose stream was never ingested still prefills the editor', async ({ page }) => {
    const missing = entries[1];

    await lib.openViaUrl();
    await lib.filterAll();
    await lib.customizeFromCard(missing.id);
    await expect(page).toHaveURL(/prefill=library/, { timeout: 15000 });
    await lib.expectEditorAlertName(missing.name);
  });

  test('the rail filters the gallery by severity and by category', async () => {
    const ready = entries[0]; // critical, category ready-signals
    const missing = entries[1]; // info, category absent-signals
    const bulk = entries[2]; // warning, category bulk-signals

    await lib.openViaUrl();
    await lib.filterAll();

    // Severity is single-select: critical → only the critical card.
    await lib.selectSeverity('critical');
    await lib.expectCardVisible(ready.id);
    await lib.expectCardAbsent(missing.id);
    await lib.selectSeverity('all'); // widen back
    await lib.expectCardVisible(missing.id);

    // Category search narrows the rail list (nothing selected yet).
    await lib.searchCategories('bulk');
    await lib.expectRailCategoryVisible('bulk-signals');
    await lib.expectRailCategoryAbsent('absent-signals');
    await lib.searchCategories('');

    // Categories sit under their pack heading, and a pack name finds all of its categories.
    await lib.expectRailPackHeading('infrastructure');
    await lib.expectRailPackHeading('observability');
    await lib.searchCategories('infrastructure');
    await lib.expectRailCategoryVisible('bulk-signals');
    await lib.expectRailCategoryAbsent('absent-signals');
    await lib.searchCategories('');

    // Category multi-select filters the gallery; clear resets it.
    await lib.toggleCategory('bulk-signals');
    await lib.expectCardVisible(bulk.id);
    await lib.expectCardAbsent(ready.id);
    await lib.clearCategories();
    await lib.expectCardVisible(ready.id);

    // C13: a search matching nothing shows the no-results state.
    await lib.search('zzz_no_such_alert_zzz');
    await lib.expectNoResults();
  });

  test('bulk install a small selection runs each alert and reports success', async () => {
    const picks = [entries[2], entries[3], entries[4]]; // three bulk cards on the ready stream

    await lib.openViaUrl();
    for (const e of picks) await lib.selectCard(e.id);
    expect(await lib.selectedCountInBar()).toBe(picks.length);

    await lib.addSelected();
    await lib.next(); // tune
    await lib.next(); // add
    await lib.expectLargeConfirmAbsent(); // <= 50, so no confirm required
    await lib.run();
    for (const e of picks) await lib.waitResult(e.id, 'installed');
    await lib.done();

    // Spot-check one installed alert via API.
    const created = await lib.getInstalledAlert(picks[0].name);
    expect(created, 'a bulk-installed alert should be readable via API').toBeTruthy();
    expect(created.destinations).toEqual([]);
    expect(created.context_attributes?.library_id).toBe(picks[0].id);
  });

  test('opens from the section tab and shows the header actions', async ({ page }) => {
    const base = process.env.ZO_BASE_URL || 'http://localhost:5080';
    await page.goto(`${base}/web/alerts?org_identifier=${getOrgIdentifier()}`);
    await lib.openViaTab();
    await lib.expectPageHeaderVisible();
  });

  test('selection persists across filters via group-select, off-screen count and clear', async () => {
    await lib.openViaUrl();

    // G2: a group's select button selects that group's cards.
    await lib.firstSelectGroup();
    expect(await lib.selectedCountInBar()).toBeGreaterThan(0);
    await lib.clearSelection();
    expect(await lib.selectedCountInBar()).toBe(0);

    // G4: a selected card that a filter pushes out of view is reported off-screen.
    await lib.selectCard(entries[2].id); // a warning bulk card
    await lib.selectSeverity('critical'); // hides warning cards
    expect(await lib.offscreenCountInBar()).toBeGreaterThan(0);

    // G5: clear empties the selection.
    await lib.selectSeverity('all');
    await lib.clearSelection();
    expect(await lib.selectedCountInBar()).toBe(0);
  });

  test('a per-alert install failure is shown per-row and can be retried', async ({ page }) => {
    // Entry `a` is a valid alert; entry `b` ships an unreadable conditions shape
    // ({and: <non-array>}), so buildInstallPayload rejects it client-side — a
    // deterministic per-row failure without depending on backend validation.
    const a = makeEntry(1, { pack: 'observability', category: 'dup',
      stream: readyStream, required_streams: [readyStream] });
    const b = makeEntry(2, { pack: 'infrastructure', category: 'dup',
      stream: readyStream, required_streams: [readyStream] });
    const brokenFile = (entry) => ({
      name: entry.name,
      stream_type: entry.stream_type,
      stream_name: entry.stream,
      is_real_time: false,
      query_condition: { type: 'custom', conditions: { and: 'not-an-array' },
        sql: '', promql: null, promql_condition: null, aggregation: null },
      trigger_condition: { period: 10, operator: '>=', threshold: 3, frequency: 10, silence: 10, timezone: 'UTC' },
      destinations: ['x'], context_attributes: {}, tags: [],
    });
    await page.unroute(MANIFEST_GLOB);
    await page.unroute(FILE_GLOB);
    await routeLibrary(page, {
      manifest: buildManifest([a, b]),
      entries: [a, b],
      fileFor: (entry) => (entry.id === b.id ? brokenFile(entry) : buildAlertFile(entry)),
    });

    await lib.openViaUrl();
    await lib.selectCard(a.id);
    await lib.selectCard(b.id);
    await lib.addSelected();
    await lib.next(); // tune
    await lib.next(); // add
    await lib.run();

    // H6: exactly one installed, one failed, with the server message shown.
    await lib.expectInstallResultCount('installed', 1);
    await lib.expectInstallResultCount('failed', 1);
    await lib.expectInstallErrorVisible();

    // H7: the failed row can be retried (it collides again and stays failed).
    await lib.expectRetryVisible();
    await lib.retryFailed();
    await lib.expectInstallResultCount('failed', 1);
  });
});
