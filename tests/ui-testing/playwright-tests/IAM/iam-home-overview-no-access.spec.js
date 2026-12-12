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
const CONTROL_USER = `${NS}_control@example.com`;
const CONTROL_ROLE = `${NS}_control_role`;

const grantsFor = (types) => types.flatMap((type) => ['AllowList', 'AllowGet'].map((permission) => ({ object: `${type}:_all_${org()}`, permission })));

// Per-signal stream grants only: the `stream` module, alerts folders and pipelines stay denied, so the server answers 403 for every section.
const GRANTS = grantsFor(['logs', 'traces', 'metrics']);
// The route itself needs the summary grant; the `stream` module grant is what opens the Streams section.
const CONTROL_GRANTS = [...GRANTS, ...grantsFor(['stream', 'summary'])];

test.describe('IAM · Home overview for a custom role without access (ENT#2879)', { tag: '@enterprise' }, () => {
    test.describe.configure({ mode: 'serial' });

    test.beforeAll(async ({ browser }) => {
        const page = await browser.newPage();
        try {
            test.skip(!(await rbacEnabled(page)), 'RBAC is off (OSS build)');
            for (const [email, role, grants] of [[USER, ROLE, GRANTS], [CONTROL_USER, CONTROL_ROLE, CONTROL_GRANTS]]) {
                made.user(email);
                const user = await req(page, 'POST', '/users', {
                    email, password: MEMBER_PASSWORD, first_name: 'IAM', last_name: 'Overview', role: 'user',
                });
                expect(user.status, `create member ${email}`).toBeLessThan(400);
                made.role(role);
                await createRole(page, role);
                const granted = await setRolePerms(page, role, grants);
                expect(granted.status, `grant role permissions ${role}`).toBeLessThan(400);
                await addRoleMembers(page, role, [email]);
            }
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
        const { context, page } = await loginAs(browser, USER, MEMBER_PASSWORD, { formTimeout: 60000, internalWait: 60000 });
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

    test('positive control: a role with the stream module grant sees the Streams section, so denied is not just absent', {
        tag: ['@iam', '@iamHomeOverview', '@regression', '@P1'],
    }, async ({ browser }) => {
        const { context, page } = await loginAs(browser, CONTROL_USER, MEMBER_PASSWORD, { formTimeout: 60000, internalWait: 60000 });
        try {
            const overview = page.waitForResponse(
                (r) => r.request().method() === 'GET' && new URL(r.url()).pathname.endsWith(`/api/${org()}/overview`),
                { timeout: 60000 },
            );
            await page.goto(`${process.env.ZO_BASE_URL}/web/?org_identifier=${org()}`);
            expect((await overview).status(), 'a role with some access gets a 200 overview').toBe(200);

            await expect(page.locator('[data-test="overview-streams-card"]'), 'streams card renders').toBeVisible({ timeout: 40000 });
            await expect(page.locator('[data-test="overview-streams-forbidden"]')).toHaveCount(0);
            await new HomePage(page).expectOverviewSectionForbidden('alerts');
        } finally {
            await context.close();
        }
    });
});
