// Copyright 2026 OpenObserve Inc.

// The Alert Library drawer inside the Add Alert form and its Apply to Form (openobserve#17703).
// Regressions for o2-enterprise#4077 items 2, 5, 6 and the #4078 draft-dialog items.
// The manifest and alert files are mocked so counts are exact; every save is real and read back.
const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { DEST, seedAlertFixturesOnce } = require('../utils/alerts-api-helpers.js');
const { makeEntry, buildManifest, buildAlertFile, routeLibrary } = require('../fixtures/alertLibraryFixture.js');
const fx = require('../utils/alert-form-fixtures.js');

let LIB_STREAM, SIDE_STREAM, OTHER_STREAM, MISSING_STREAM;
const DESCRIPTION = 'AFS library description';
const ROW_TEMPLATE = 'AFS row {cnt}';
const FILE_TAG = 'team:afs';

test.describe('Alert form library drawer', { tag: ['@alertsForm', '@alerts', '@all'] }, () => {
    test.describe.configure({ mode: 'parallel' });
    let pm;
    let afs;
    let libEntries;
    const created = [];
    const folders = [];

    test.beforeAll(async ({ request }) => {
        // Named per beforeAll: a parallel worker runs this hook again for later tests, after its afterAll deleted the last stream.
        LIB_STREAM = fx.afsStream('lib');
        SIDE_STREAM = fx.afsStream('libside');
        OTHER_STREAM = fx.afsStream('nolib');
        MISSING_STREAM = fx.afsStream('libmissing');
        const rows = fx.levelRows({ errors: 3, infos: 20, marker: LIB_STREAM });
        await fx.seedLogStream({ request }, LIB_STREAM, rows);
        await fx.seedLogStream({ request }, SIDE_STREAM, rows);
        await fx.seedLogStream({ request }, OTHER_STREAM, rows);
    });

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        await seedAlertFixturesOnce(page);
        pm = new PageManager(page);
        afs = pm.alertFormSections;

        // Names carry the auto_afs_ prefix, so an alert saved from them is swept by cleanup.spec.js.
        libEntries = ['critical', 'warning', 'info'].map((severity, i) => makeEntry(i, {
            name: fx.afsName(`lib_${severity}`), title: `AFS ${severity} library alert`, severity,
            pack: 'observability', category: 'afs-signals', stream: LIB_STREAM, required_streams: [LIB_STREAM],
            description: DESCRIPTION, content_hash: `afshash${i}`,
        }));
        const side = makeEntry(3, {
            name: fx.afsName('lib_side'), pack: 'observability', category: 'afs-signals',
            stream: SIDE_STREAM, required_streams: [SIDE_STREAM],
        });
        const missing = makeEntry(4, {
            name: fx.afsName('lib_missing'), pack: 'observability', category: 'afs-signals',
            stream: MISSING_STREAM, required_streams: [MISSING_STREAM],
        });
        const entries = [...libEntries, side, missing];
        await routeLibrary(page, {
            manifest: buildManifest(entries),
            entries,
            fileFor: (entry) => ({ ...buildAlertFile(entry), row_template: ROW_TEMPLATE, tags: [FILE_TAG] }),
        });
    });

    test.afterEach(async ({ page }, testInfo) => {
        const leaked = await fx.deleteAlerts(page, created.splice(0));
        expect(leaked, 'every alert a test saved is deleted').toEqual([]);
        for (const folder of folders.splice(0)) expect(await fx.deleteAlertFolder(page, folder)).toBe(200);
        testLogger.testEnd(testInfo.title, testInfo.status);
    });

    test.afterAll(async ({ request }) => {
        for (const stream of [LIB_STREAM, SIDE_STREAM, OTHER_STREAM]) {
            expect(await fx.deleteStream({ request }, stream)).toBe(200);
        }
    });

    test('Browse Alert Library (N) counts the drawer rows; a stream with no match shows no number and every ready entry', { tag: ['@P1'] }, async () => {
        await afs.openNewFormFromList();
        await afs.pickStream('logs', LIB_STREAM);
        // o2-enterprise#4077 item 6: the button counts with the drawer's own rule (3 entries on this stream).
        await afs.expectLibraryButton('Browse Alert Library (3)');
        await afs.openLibraryDrawer();
        await afs.expectLibraryRows(3);
        await afs.closeLibraryDrawer();

        await afs.pickStream('logs', OTHER_STREAM);
        await afs.expectLibraryButton('Browse Alert Library');
        await afs.openLibraryDrawer();
        // Ready entries only: 3 on the library stream and 1 on the side stream; the missing stream's entry is not ready.
        await afs.expectLibraryRows(4);
        await afs.expectLibraryFallbackShown();
    });

    test('Apply to Form keeps the folder the form was opened in, and the alert saves there', { tag: ['@P1'] }, async ({ page }) => {
        const folderId = await fx.createAlertFolder(page, fx.afsName('folder'));
        folders.push(folderId);
        const entry = libEntries[0];

        await afs.openNewFormFromList(folderId);
        await afs.expectHeaderFolder(folderId);
        await afs.openLibraryDrawer();
        await afs.applyLibraryEntry(entry.id);

        // o2-enterprise#4077 item 2: the header and URL keep folder X after Apply.
        await expect(page).toHaveURL(new RegExp(`[?&]folder=${folderId}(&|$)`), { timeout: 15000 });
        await afs.expectStreamPicked('logs', LIB_STREAM);
        await afs.expectHeaderName(entry.name);
        await afs.expectHeaderFolder(folderId);

        await afs.pickDestination(DEST);
        const saved = await afs.saveAndReadBack();
        created.push({ id: saved.id, folder: folderId });
        expect(saved.url).toContain(`folder=${folderId}`);
        expect(saved.alert.folder_id).toBe(folderId);
        expect(saved.alert.name).toBe(entry.name);
    });

    test('Apply to Form saves the description, row template, priority, tags and library ids', { tag: ['@P1'] }, async () => {
        const entry = libEntries[1];
        await afs.openNewFormFromList();
        await afs.openLibraryDrawer();
        await afs.applyLibraryEntry(entry.id);
        await afs.expectStreamPicked('logs', LIB_STREAM);
        await afs.expectAlertKind('false');
        await afs.expectSqlQueryShown(`FROM "${LIB_STREAM}"`);

        await afs.pickDestination(DEST);
        const saved = await afs.saveAndReadBack();
        created.push({ id: saved.id });
        // o2-enterprise#4077 item 5: the same fields bulk add keeps (libraryInstall.buildInstallPayload).
        expect(saved.alert.name).toBe(entry.name);
        expect(saved.alert.description).toBe(DESCRIPTION);
        expect(saved.alert.row_template).toBe(ROW_TEMPLATE);
        // A warning-severity entry installs as priority 3 (constants/alertLibrary SEVERITY_TO_PRIORITY).
        expect(saved.alert.priority).toBe(3);
        expect(saved.alert.tags).toEqual(expect.arrayContaining([FILE_TAG, 'pack:observability']));
        expect(saved.alert.context_attributes).toMatchObject({ library_id: entry.id, library_hash: entry.content_hash });
        expect(saved.alert.query_condition.type).toBe('sql');
        expect(saved.alert.query_condition.sql).toContain(`"${LIB_STREAM}"`);
    });

    test('Keep draft on /alerts/add lands on the library alert and the draft dialog does not come back', { tag: ['@P1'] }, async ({ page }) => {
        const entry = libEntries[0];
        await afs.openAddRoute();
        await afs.nameAlert(fx.afsName('kept'));
        await afs.openLibraryDrawer();
        await afs.applyLibraryEntry(entry.id);
        await afs.keepDraftOnLeave();

        await afs.expectStreamPicked('logs', LIB_STREAM);
        await afs.expectHeaderName(entry.name);
        await expect(page).toHaveURL(/prefill=library/);
        // o2-enterprise#4078: Keep draft must not re-open "Unsaved draft" over the applied alert.
        await afs.expectNoRestoreDialogFor(5000);

        await afs.pickDestination(DEST);
        const saved = await afs.saveAndReadBack();
        created.push({ id: saved.id });
        expect(saved.alert.name).toBe(entry.name);
        expect(saved.alert.stream_name).toBe(LIB_STREAM);
    });

    test('Keep draft from the list-hosted form lands on the library alert and the draft dialog does not come back', { tag: ['@P1'] }, async ({ page }) => {
        const entry = libEntries[2];
        await afs.openNewFormFromList();
        await afs.nameAlert(fx.afsName('kept'));
        await afs.openLibraryDrawer();
        await afs.applyLibraryEntry(entry.id);
        await afs.keepDraftOnLeave();

        await afs.expectStreamPicked('logs', LIB_STREAM);
        await afs.expectHeaderName(entry.name);
        await expect(page).toHaveURL(/prefill=library/);
        // o2-enterprise#4078 item 7: Keep draft from the list-hosted form must not re-open "Unsaved draft" either.
        await afs.expectNoRestoreDialogFor(5000);

        await afs.pickDestination(DEST);
        const saved = await afs.saveAndReadBack();
        created.push({ id: saved.id });
        expect(saved.alert.name).toBe(entry.name);
        expect(saved.alert.stream_name).toBe(LIB_STREAM);
    });

    test('Stay keeps the edits: the URL drops prefill=library and a reload restores the user form', { tag: ['@P1'] }, async ({ page }) => {
        const mine = fx.afsName('stay');
        // On /alerts/add the form stays mounted, so Stay takes the path 2d6b7a7c fixed (prefill cleared from URL and storage).
        await afs.openAddRoute();
        await afs.nameAlert(mine);
        await afs.pickStream('logs', OTHER_STREAM);
        await afs.waitForStoredDraftContaining(mine);

        await afs.openLibraryDrawer();
        await afs.applyLibraryEntry(libEntries[0].id);
        await afs.expectLeaveDialog();
        await expect(page).toHaveURL(/prefill=library/);
        await afs.stayOnLeave();

        // o2-enterprise#4078 (2d6b7a7c): Stay clears the declined library alert from the URL and storage.
        await expect(page).not.toHaveURL(/prefill=library/, { timeout: 15000 });
        await afs.expectHeaderName(mine);
        await afs.reloadAndContinueDraft();
        await expect(page).not.toHaveURL(/prefill=library/);
        await afs.expectHeaderName(mine);
        await afs.expectStreamPicked('logs', OTHER_STREAM);

        await afs.pickIntent('countWhere');
        await afs.expectSentenceWhere('level', 'error');
        await afs.setSentenceThreshold(1);
        await afs.pickDestination(DEST);
        const saved = await afs.saveAndReadBack();
        created.push({ id: saved.id });
        expect(saved.alert.name).toBe(mine);
        expect(saved.alert.stream_name).toBe(OTHER_STREAM);
        expect(saved.alert.context_attributes?.library_id).toBeUndefined();
    });
});
