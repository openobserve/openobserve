// Copyright 2026 OpenObserve Inc.

// The sectioned Add Alert form (openobserve#17703): sections, intent chips, Show SQL, the schedule
// gap note and the Save footer. Every saved case reads the alert back through the API.
const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { DEST, seedAlertFixturesOnce } = require('../utils/alerts-api-helpers.js');
const fx = require('../utils/alert-form-fixtures.js');

let STREAM;

test.describe('Alert form sections', { tag: ['@alertsForm', '@alerts', '@all'] }, () => {
    test.describe.configure({ mode: 'parallel' });
    let pm;
    let afs;
    const created = [];

    test.beforeAll(async ({ request }) => {
        // Named per beforeAll: a parallel worker runs this hook again for later tests, after its afterAll deleted the last stream.
        STREAM = fx.afsStream('sections');
        // 3 error rows beside 20 info rows: Count events picks level = error, the error-like minority.
        await fx.seedLogStream({ request }, STREAM, fx.levelRows({ errors: 3, infos: 20, marker: STREAM }));
    });

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        await seedAlertFixturesOnce(page);
        pm = new PageManager(page);
        afs = pm.alertFormSections;
    });

    test.afterEach(async ({ page }, testInfo) => {
        const leaked = await fx.deleteAlerts(page, created.splice(0));
        expect(leaked, 'every alert a test saved is deleted').toEqual([]);
        testLogger.testEnd(testInfo.title, testInfo.status);
    });

    test.afterAll(async ({ request }) => {
        expect(await fx.deleteStream({ request }, STREAM)).toBe(200);
    });

    test('a blank form refuses Save, names Name and the watch section, and the link focuses Name', { tag: ['@P1'] }, async ({ page }) => {
        await afs.openNewFormFromList();

        await afs.clickSaveExpectingNoSave();
        // Wording from o2-enterprise#4078 (fixed in 9592baad): the visible section title and Name, count included.
        await afs.expectSaveBlocked('Fix 2 issues', '2 issues in Name and What should we watch?');
        await afs.followSaveReasonToName();

        const name = fx.afsName('footer');
        await afs.nameAlert(name);
        await afs.expectSaveBlocked('Fix 1 issue', '1 issue in What should we watch?');
        expect(await fx.alertIdByName(page, name), 'nothing was saved').toBeNull();
    });

    test('the watch section locks the others until a stream is picked; Count events saves its sentence', { tag: ['@P0'] }, async ({ page }) => {
        const name = fx.afsName('count');
        await afs.openNewFormFromList();
        // Locked lines from en-US alerts.sections.locked.
        await afs.expectSectionLocked('condition', 'Pick a stream first');
        await afs.expectSectionLocked('notify', 'Set when to alert first');

        await afs.nameAlert(name);
        await afs.pickStream('logs', STREAM);
        await afs.expectSectionOpen('watch', 'What should we watch?');
        await afs.expectSectionOpen('condition', 'When should we alert you?');
        await afs.expectSectionOpen('notify', 'Who should hear about it?');

        await afs.pickIntent('countWhere');
        await afs.expectSentenceWhere('level', 'error');
        await afs.setSentenceThreshold(2);
        await afs.pickDestination(DEST);
        const saved = await afs.saveAndReadBack();
        created.push({ id: saved.id });

        expect(saved.alert.name).toBe(name);
        expect(saved.alert.stream_type).toBe('logs');
        expect(saved.alert.stream_name).toBe(STREAM);
        expect(saved.alert.is_real_time).toBe(false);
        expect(saved.alert.query_condition.type).toBe('custom');
        expect(saved.alert.query_condition.aggregation ?? null).toBeNull();
        expect(fx.leafConditions(saved.alert)).toEqual([{ column: 'level', operator: '=', value: 'error' }]);
        expect(saved.alert.trigger_condition.threshold).toBe(2);
        expect(saved.alert.destinations).toEqual([DEST]);
    });

    test('Percentile shows a p95 query in Show SQL and saves the aggregation', { tag: ['@P1'] }, async () => {
        await afs.openNewFormFromList();
        await afs.nameAlert(fx.afsName('pct'));
        await afs.pickStream('logs', STREAM);
        await afs.pickIntent('percentile');
        await afs.pickSentenceMeasure('latency_ms');
        // The percentile chip writes p95 of the measure (alertIntents.ts buildEventFill, PR #17703).
        await afs.expectShownSql(STREAM, { has: ['approx_percentile_cont', 'latency_ms', '0.95'] });

        await afs.setSentenceThreshold(500);
        await afs.pickDestination(DEST);
        const saved = await afs.saveAndReadBack();
        created.push({ id: saved.id });

        const agg = saved.alert.query_condition.aggregation;
        expect(agg, 'the percentile is saved as an aggregation').toBeTruthy();
        expect(agg.function).toBe('p95');
        expect(agg.having.column).toBe('latency_ms');
        expect(Number(agg.having.value)).toBe(500);
        expect(agg.group_by ?? []).toEqual([]);
    });

    test('switching from Percentile to Count events undoes the percentile', { tag: ['@P1'] }, async () => {
        await afs.openNewFormFromList();
        await afs.nameAlert(fx.afsName('switch'));
        await afs.pickStream('logs', STREAM);
        await afs.pickIntent('percentile');
        await afs.pickSentenceMeasure('latency_ms');
        await afs.expectShownSql(STREAM, { has: ['approx_percentile_cont'] });

        await afs.pickIntent('countWhere');
        await afs.expectIntentPressed('percentile', false);
        await afs.expectSentenceWhere('level', 'error');
        await afs.expectShownSql(STREAM, { has: ['level', "'error'"], hasNot: ['approx_percentile_cont'] });

        await afs.setSentenceThreshold(4);
        await afs.pickDestination(DEST);
        const saved = await afs.saveAndReadBack();
        created.push({ id: saved.id });
        expect(saved.alert.query_condition.aggregation ?? null, 'no percentile left behind').toBeNull();
        expect(fx.leafConditions(saved.alert)).toEqual([{ column: 'level', operator: '=', value: 'error' }]);
        expect(saved.alert.trigger_condition.threshold).toBe(4);
    });

    test('Build It Myself saves the filter it shows in Show SQL', { tag: ['@P1'] }, async () => {
        await afs.openNewFormFromList();
        await afs.nameAlert(fx.afsName('scratch'));
        await afs.pickStream('logs', STREAM);
        await afs.buildItMyself();
        await afs.addBuilderCondition('level', '=', 'error');
        await afs.setBuilderThreshold(1);
        await afs.expectShownSql(STREAM, { has: ['level', "'error'"] });

        await afs.pickDestination(DEST);
        const saved = await afs.saveAndReadBack();
        created.push({ id: saved.id });
        expect(saved.alert.query_condition.type).toBe('custom');
        expect(fx.leafConditions(saved.alert)).toEqual([{ column: 'level', operator: '=', value: 'error' }]);
        expect(saved.alert.trigger_condition.threshold).toBe(1);
    });

    test('a look back shorter than Check every shows the gap note, and its fix saves period = frequency', { tag: ['@P1'] }, async () => {
        await afs.openNewFormFromList();
        await afs.nameAlert(fx.afsName('gap'));
        await afs.pickStream('logs', STREAM);
        await afs.buildItMyself();
        await afs.addBuilderCondition('level', '=', 'error');
        await afs.setBuilderThreshold(1);
        await afs.setLookBackMinutes(5);
        await afs.setCheckEveryMinutes(10);
        // en-US alerts.form.schedule.gapNote and alerts.guard.checkEvery; the fix checks as often as the look back.
        await afs.expectGapNote('5 minutes between checks are never read.', 'Check every 5 minutes');
        await afs.applyGapFix();
        await afs.expectCheckEvery(5);

        await afs.pickDestination(DEST);
        const saved = await afs.saveAndReadBack();
        created.push({ id: saved.id });
        expect(saved.alert.trigger_condition.period).toBe(5);
        expect(saved.alert.trigger_condition.frequency).toBe(5);
    });
});
