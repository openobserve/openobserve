// IAM → Edit Role · scale and layout (SC-01 .. SC-03)
//
// Plan: .claude/commands/nvpworkflow/iam-roles-redesign-tests.md (Wave 2, flows 25-27)
//
// The redesign exists because the old recursive tree hung on a role with thousands of
// grants. U-12 guards the module pane's first paint; these guard the two things it
// does not: a role that ALREADY holds a thousand grants has to open at all, and the
// Table -> JSON -> Table round trip must be lossless at that size.
//
// Grants are seeded through the API, not the UI — ticking a thousand boxes would test
// Playwright, not the editor.
//
// ENTERPRISE ONLY, and needs a build carrying openobserve#14682.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const PageManager = require('../../pages/page-manager.js');
const { openNavFlyoutChild } = require('../../pages/commonActions.js');
const testLogger = require('../utils/test-logger.js');
const {
    ns, req, listRoles, createRole, setRolePerms, getPerms, makeTracker, uniq, org,
} = require('./iam-fixtures.js');

// This file's own namespace. Every artifact it creates lives under it, and its
// sweeps delete only it: the eleven IAM specs run in parallel and, through a
// shared `ui_auto` prefix, used to delete each other's fixtures mid-test.
const NS = ns('scl');

// What this spec made, so teardown deletes exactly that — never a prefix sweep,
// which is what had the IAM specs deleting each other's fixtures mid-test.
const made = makeTracker();

const obj = (resource) => `${resource}:_all_${org()}`;

// Enough to have broken the old tree, few enough to seed in one PUT.
const BULK = 1000;
const S_PREFIX = `${NS}_sc_s`;

// A role holding grants across many shapes at once, for the JSON round trip.
const MIXED_RESOURCES = [
    'function', 'pipeline', 'template', 'destination', 'enrichment_table',
    'settings', 'dfolder', 'afolder', 'rfolder', 'stream', 'logs',
];

test.describe('IAM · Edit Role · scale and layout', { tag: '@enterprise' }, () => {
    // Serial, NOT parallel. every test in this file creates roles under one namespace and afterAll sweeps that
    // namespace, and beforeAll/afterAll run once PER WORKER — not per file. Under
    // `fullyParallel: true` this file's tests spread across workers, so each worker runs
    // its own sweep and they delete each other's roles mid-test: measured as
    // "teardown left roles behind: <this file's own prefix>". Serial pins the file to one
    // worker, so there is exactly one setup and one teardown.
    test.describe.configure({ mode: 'serial' });

    let pm;

    const freshRole = async (page, tag) => {
        const name = `${NS}_sl_${tag}_${uniq()}`;
        made.role(name);
        await createRole(page, name);
        return name;
    };

    test.beforeAll(async ({ browser }) => {
        const page = await browser.newPage();
        try {
        } finally {
            await page.close();
        }
    });

    test.afterAll(async ({ browser }) => {
        const page = await browser.newPage();
        try {
            const removed = (await made.cleanup(page)).roles;
            testLogger.info(`teardown removed ${removed.length} roles`);
            const left = await made.survivors(page);
            if (left.length) throw new Error(`teardown left its own artifacts behind: ${left}`);
        } finally {
            await page.close();
        }
    });

    test.beforeEach(async ({ page }) => {
        await navigateToBase(page);
        pm = new PageManager(page);
        const cfg = await req(page, 'GET', '/config');
        expect(cfg.status, 'GET /config must answer before RBAC can be judged off').toBe(200);
        test.skip(cfg.body.rbac_enabled !== true, `RBAC is off on this server (build_type=${cfg.body.build_type})`);
        await openNavFlyoutChild(page, 'iam');
        await pm.rolesPage.rolesTab.waitFor({ state: 'visible', timeout: 30000 });
    });

    // ---------------- flow 25 ----------------

    test('SC-01 · a role with 1,000 stream grants opens, counts them, and stays usable', {
        tag: ['@iam', '@iamRolesScale', '@P1', '@slow', '@all']
    }, async ({ page }) => {
        const name = await freshRole(page, 'bulk');

        // The grants need no real streams behind them: the editor renders what the
        // role HOLDS, and inventing 1,000 streams would be a far slower test.
        const grants = Array.from({ length: BULK }, (_, i) => ({
            object: `logs:${S_PREFIX}_${i}`,
            permission: 'AllowGet',
        }));
        const put = await setRolePerms(page, name, grants);
        expect(put.status, `the API refused a ${BULK}-grant role: ${JSON.stringify(put.body)}`).toBeLessThan(400);
        await expect
            .poll(async () => (await getPerms(page, name)).length, { timeout: 60000 })
            .toBe(BULK);

        const started = Date.now();
        await pm.rolesPage.gotoRoles();
        await pm.rolesPage.openRole(name);
        // The counter must reach the real number, not stall on the "—" placeholder
        // and not flash a real 0 (o2-enterprise#2697).
        await pm.rolesPage.waitForGrantsSettled(BULK);
        const elapsed = Date.now() - started;

        // A hard budget is the only thing standing between the old hang returning and
        // nobody noticing.
        expect(elapsed, `opening a ${BULK}-grant role took ${elapsed}ms`).toBeLessThan(60000);

        // "Opened" is not "usable": the rail must still navigate afterwards.
        await pm.rolesPage.openModule('stream');
        await expect(pm.rolesPage.pane).toBeVisible({ timeout: 30000 });
        await pm.rolesPage.openSummary({ timeout: 30000 });
    });

    // ---------------- flow 26 ----------------

    test('SC-02 · Table to JSON and back leaves the count unchanged and stages nothing', {
        tag: ['@iam', '@iamRolesScale', '@P1', '@all']
    }, async ({ page }) => {
        const name = await freshRole(page, 'roundtrip');

        // Many shapes at once, because the round trip has to re-serialise each kind —
        // folder-scoped, flat, stream-typed and _all_ — and a single shape would hide
        // a loss in the others.
        const grants = MIXED_RESOURCES.map((r) => ({ object: obj(r), permission: 'AllowList' }));
        const put = await setRolePerms(page, name, grants);
        expect(put.status, `the API refused the mixed role: ${JSON.stringify(put.body)}`).toBeLessThan(400);
        const stored = (await getPerms(page, name)).length;
        expect(stored, 'the mixed fixture stored nothing').toBeGreaterThan(0);

        await pm.rolesPage.gotoRoles();
        await pm.rolesPage.openRole(name);
        await pm.rolesPage.waitForGrantsSettled(stored);

        await pm.rolesPage.showJsonButton.click();
        await expect(pm.rolesPage.permissionsCount).toContainText(String(stored), { timeout: 30000 });

        await pm.rolesPage.showTableButton.click();
        await expect(pm.rolesPage.permissionsCount).toContainText(String(stored), { timeout: 30000 });

        // Looking at the JSON is not editing it — a round trip that stages changes
        // would let an untouched role be rewritten by a stray Save.
        // Review Changes always renders in table view; List-only grants raise no companion gap, so it stays disabled.
        await expect(pm.rolesPage.unsavedCount, 'the Table -> JSON -> Table round trip staged changes').toHaveCount(0);
        await expect(pm.rolesPage.reviewChangesButton).toBeDisabled();

        const payload = await pm.rolesPage.saveAndCapture({ expectRequest: false });
        if (payload) {
            expect(payload.add, 'the round trip sent additions').toEqual([]);
            expect(payload.remove, 'the round trip sent removals').toEqual([]);
        }
        await expect
            .poll(async () => (await getPerms(page, name)).length, { timeout: 15000 })
            .toBe(stored);
    });

    // ---------------- flow 27 ----------------

    test('SC-03 · the rail runs to the bottom of the page, and survives phone width', {
        tag: ['@iam', '@iamRolesScale', '@P2', '@all']
    }, async ({ page }) => {
        const name = await freshRole(page, 'layout');
        await pm.rolesPage.gotoRoles();
        await pm.rolesPage.openRole(name);
        await pm.rolesPage.waitForGrantsSettled(0);

        const rail = await pm.rolesPage.rail.boundingBox();
        const save = await pm.rolesPage.saveButton.boundingBox();
        expect(rail, 'the module rail did not render').toBeTruthy();
        expect(save, 'the Save button did not render').toBeTruthy();

        // The rail must reach down to the action row rather than stopping short and
        // leaving dead space — the layout complaint the redesign set out to fix.
        const railBottom = rail.y + rail.height;
        const saveTop = save.y;
        expect(
            Math.abs(railBottom - (saveTop + save.height)) < 200 || railBottom > saveTop,
            `rail bottom ${railBottom} is far above the action row at ${saveTop}`,
        ).toBe(true);

        // Phone width: the rail may collapse, but the editor must stay operable.
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForTimeout(1500);
        await expect(pm.rolesPage.permissionsSection).toBeVisible({ timeout: 15000 });
        const item = pm.rolesPage.railItem('function');
        if (await item.isVisible({ timeout: 5000 }).catch(() => false)) {
            await pm.rolesPage.openModule('function');
            await expect(pm.rolesPage.pane).toBeVisible({ timeout: 15000 });
        }
        await page.setViewportSize({ width: 1280, height: 800 });
    });

    test('SC-04 · a stream past the first loaded page is found by the pane search (ENT#386)', {
        tag: ['@iam', '@iamRolesScale', '@regression', '@P1', '@all']
    }, async ({ page }) => {
        test.setTimeout(240000);
        // the old pane searched only the first 50 rows it had loaded, so the target must sort after them
        const seed = `${NS}_s386_${uniq()}`;
        const fillers = Array.from({ length: 60 }, (_, i) => `${seed}_${String(i).padStart(2, '0')}`);
        const target = `zz_${seed}_probe`;
        const streams = [...fillers, target];
        try {
            for (const stream of streams) {
                const { status } = await req(page, 'POST', `/${stream}/_json`, [{ message: 'ent386 seed', level: 'info' }]);
                expect(status, `ingest into ${stream}`).toBeLessThan(400);
            }
            await expect
                .poll(async () => {
                    const list = (await req(page, 'GET', '/streams?type=logs')).body?.list || [];
                    return list.filter((s) => streams.includes(s.name)).length;
                }, { timeout: 60000 })
                .toBe(streams.length);
            const allLogs = (await req(page, 'GET', '/streams?type=logs')).body?.list || [];
            expect(allLogs.length, 'the org needs more than one loaded batch of log streams').toBeGreaterThan(50);

            const name = await freshRole(page, 'search386');
            await pm.rolesPage.gotoRoles();
            await pm.rolesPage.openRole(name);
            await pm.rolesPage.waitForGrantsSettled(0);
            await pm.rolesPage.openModule('stream');
            await pm.rolesPage.openEntity('logs').click();
            await expect(pm.rolesPage.paneSearch).toBeVisible({ timeout: 30000 });
            await expect(pm.rolesPage.panePaginationInfo).toBeVisible({ timeout: 30000 });
            await expect(pm.rolesPage.entityActionCell(target, 'AllowGet')).toHaveCount(0);

            await pm.rolesPage.paneSearch.fill(target);
            await expect(pm.rolesPage.entityRowCells(target).first()).toBeVisible({ timeout: 30000 });
            await expect(pm.rolesPage.panePaginationInfo).toContainText(/1\s*-\s*1\s+of\s+1\b/, { timeout: 15000 });
            await expect(pm.rolesPage.paneNoMatch).toHaveCount(0);
        } finally {
            for (const stream of streams) {
                await req(page, 'DELETE', `/streams/${stream}?type=logs`).catch(() => {});
            }
        }
    });
});
