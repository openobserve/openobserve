// Copyright 2026 OpenObserve Inc.

// A real server 403 must render per section as "You don't have access", not as a load error.

const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const { HomePage } = require('../../pages/generalPages/homePage.js');
const {
    ns, req, createRole, setRolePerms, addRoleMembers, makeTracker, loginAs, MEMBER_PASSWORD, org, rbacEnabled,
} = require('./iam-fixtures.js');

// Per-run suffix: a worker that died before afterAll leaves its user behind, and a retry must not collide with it.
const NS = `${ns('hov')}_${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
const made = makeTracker();
const USER = `${NS}_member@example.com`;
const ROLE = `${NS}_role`;

// Streams and folders, but nothing on summary, alerts, incidents or anomalies.
const GRANTS = [
    'logs', 'traces', 'metrics', 'dfolder', 'afolder', 'downtime_folder', 'synthetics', 'db_monitoring', 'service_streams',
].flatMap((type) => ['AllowList', 'AllowGet'].map((permission) => ({ object: `${type}:_all_${org()}`, permission })));

test.describe('IAM · Home overview for a custom role without access (ENT#2879)', { tag: '@enterprise' }, () => {
    test.describe.configure({ mode: 'serial' });

    test.beforeAll(async ({ browser }) => {
        const page = await browser.newPage();
        try {
            test.skip(!(await rbacEnabled(page)), 'RBAC is off (OSS build)');
            made.user(USER);
            const user = await req(page, 'POST', '/users', {
                email: USER, password: MEMBER_PASSWORD, first_name: 'IAM', last_name: 'Overview', role: 'user',
            });
            expect(user.status, 'create member').toBeLessThan(400);
            made.role(ROLE);
            await createRole(page, ROLE);
            const grants = await setRolePerms(page, ROLE, GRANTS);
            expect(grants.status, 'grant role permissions').toBeLessThan(400);
            await addRoleMembers(page, ROLE, [USER]);
        } finally {
            await page.close();
        }
    });

    test.afterAll(async ({ browser }) => {
        const page = await browser.newPage();
        try {
            await made.cleanup(page);
            const left = await made.survivors(page);
            if (left.length) throw new Error(`teardown left its own artifacts behind: ${left}`);
        } finally {
            await page.close();
        }
    });

    test('each denied Overview section says "You don\'t have access", none says it failed to load', {
        tag: ['@iam', '@iamHomeOverview', '@regression', '@P1'],
    }, async ({ browser }) => {
        const { context, page } = await loginAs(browser, USER, MEMBER_PASSWORD);
        try {
            const overview = page.waitForResponse(
                (r) => r.request().method() === 'GET' && new URL(r.url()).pathname.endsWith(`/api/${org()}/overview`),
                { timeout: 60000 },
            );
            await page.goto(`${process.env.ZO_BASE_URL}/web/?org_identifier=${org()}`);
            expect((await overview).status(), 'the server itself must refuse the overview').toBe(403);

            const home = new HomePage(page);
            for (const section of ['alerts', 'streams']) {
                await home.expectOverviewSectionForbidden(section);
            }
            await home.expectNoOverviewErrorStates();
            testLogger.info('Overview showed per-section no-access for a real custom role');
        } finally {
            await context.close();
        }
    });
});
