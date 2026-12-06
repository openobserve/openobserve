// Copyright 2026 OpenObserve Inc.
// The shared-app routes, the vendor and the toolset record are stubbed at the network layer, so no
// vendor account, saved app or backend support for shared apps is needed.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');

const TOOLSET_ID = 'ts_shared_stub';
const META_ORG = '_meta';
const SLACK_MCP_URL = 'https://mcp.slack.com/mcp';
const SLACK_AUTHORIZE = 'https://slack.com/oauth/v2_user/authorize';

const orgId = () => process.env['ORGNAME'] || 'default';
const baseUrl = () => process.env['ZO_BASE_URL'] || 'http://localhost:5080';

const slackApp = (saved) => ({
    preset_id: 'slack',
    label: 'Slack',
    configured: !!saved,
    ...(saved ? { client_id: saved.client_id, client_secret: '***' } : {}),
    authorize_url: SLACK_AUTHORIZE,
    token_url: 'https://slack.com/api/oauth.v2.user.access',
    scope: 'search:read.public',
});

/** The `_meta` operator routes, backed by `state.saved` so a save shows up on the next read. */
async function stubOperatorApi(context, state) {
    const api = `**/api/${META_ORG}/ai/toolsets`;
    await context.route(`${api}/shared_apps`, (route) =>
        route.fulfill({
            json: { allow_org_override: true, apps: [slackApp(state.saved)] },
        }),
    );
    await context.route(`${api}/shared_apps/slack`, (route) => {
        if (route.request().method() !== 'PUT') return route.fallback();
        state.saved = route.request().postDataJSON();
        return route.fulfill({ json: slackApp(state.saved) });
    });
    await context.route(`${api}/oauth/redirect_uri`, (route) =>
        route.fulfill({
            json: { redirect_uri: `${baseUrl()}/web/ai/toolsets/oauth/callback` },
        }),
    );
}

/** What any org sees: Slack has an installation app. */
async function stubAvailable(context) {
    await context.route(`**/api/${orgId()}/ai/toolsets/shared_apps/available`, (route) =>
        route.fulfill({ json: { allow_org_override: true, presets: ['slack'] } }),
    );
    await context.route(`**/api/${orgId()}/ai/toolsets/oauth/redirect_uri`, (route) =>
        route.fulfill({
            json: { redirect_uri: `${baseUrl()}/web/ai/toolsets/oauth/callback` },
        }),
    );
}

const sharedToolsetRecord = (connected) => ({
    id: TOOLSET_ID,
    name: 'slack',
    kind: 'mcp',
    description: 'Slack',
    needs_credentials: false,
    data: {
        url: SLACK_MCP_URL,
        timeout_seconds: 30,
        headers: {},
        preset: { id: 'slack', revision: 1 },
        auth: {
            type: 'oauth_authorization_code',
            app: 'shared',
            ...(connected
                ? { connected_as: 'stub-bot@example.com', access_token: '***', refresh_token: '***' }
                : {}),
        },
    },
});

test.describe('AI Toolsets shared OAuth apps', { tag: '@enterprise' }, () => {
    test.describe.configure({ mode: 'serial' });
    let pm;
    let available;

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        pm = new PageManager(page);
        if (available === undefined) {
            available = await pm.aiToolsetsFormValidation.navigateToAiToolsets();
        }
        test.skip(!available, 'AI Toolsets is an enterprise-only feature — absent in the OSS build');
    });

    test('the operator saves an app in _meta', {
        tag: ['@ai-toolsets-shared-apps', '@P1'],
    }, async ({ page, context }) => {
        const state = { saved: null };
        await stubOperatorApi(context, state);
        await page.goto(
            `${baseUrl()}/web/settings/ai_toolsets?org_identifier=${META_ORG}&view=shared_apps`,
        );
        const tab = page.locator('[data-test="ai-shared-apps-tab"]');
        // Without the _meta org in this environment the view does not exist, as in any other org.
        test.skip(
            !(await tab.isVisible({ timeout: 30000 }).catch(() => false)),
            'the _meta org is not available to this user',
        );

        await expect(page.locator('[data-test="ai-shared-app-slack-status"]')).toHaveText(
            'Not configured',
        );
        await expect(page.locator('[data-test="ai-shared-apps-redirect-uri"] input')).toHaveValue(
            `${baseUrl()}/web/ai/toolsets/oauth/callback`,
        );
        await expect(page.locator('[data-test="ai-shared-apps-region-note"]')).toBeVisible();

        await page.locator('[data-test="ai-shared-app-slack-edit"]').click();
        await expect(page.locator('[data-test="ai-shared-app-authorize-url"] input')).toHaveValue(
            SLACK_AUTHORIZE,
        );
        await page.locator('[data-test="ai-shared-app-client-id"] input').fill('stub-client');
        await page.locator('[data-test="ai-shared-app-client-secret"] input').fill('stub-secret');
        await page.locator('[data-test="ai-shared-app-save"]').click();

        await expect(page.locator('[data-test="ai-shared-app-slack-status"]')).toHaveText(
            'Configured',
            { timeout: 15000 },
        );
        expect(state.saved).toMatchObject({
            client_id: 'stub-client',
            client_secret: 'stub-secret',
            authorize_url: SLACK_AUTHORIZE,
        });
    });

    test('an org admin picks Slack and gets the installation app', {
        tag: ['@ai-toolsets-shared-apps', '@P1'],
    }, async ({ page, context }) => {
        await stubAvailable(context);
        const created = [];
        await context.route(`**/api/${orgId()}/ai/toolsets`, (route) => {
            if (route.request().method() !== 'POST') return route.fallback();
            created.push(route.request().postDataJSON());
            return route.fulfill({ json: { id: TOOLSET_ID } });
        });
        await page.goto(
            `${baseUrl()}/web/settings/ai_toolsets?org_identifier=${orgId()}&action=add&preset=slack`,
        );

        await expect(page.locator('[data-test="ai-toolset-oauth-app-shared"]')).toBeVisible({
            timeout: 30000,
        });
        for (const field of ['authorize-url', 'token-url', 'client-id', 'client-secret'])
            await expect(page.locator(`[data-test="ai-toolset-${field}"]`)).toHaveCount(0);

        await page.locator('[data-test="ai-toolset-save-btn"]').click();
        await expect.poll(() => created.length, { timeout: 15000 }).toBe(1);
        expect(created[0].data.auth).toEqual({ type: 'oauth_authorization_code', app: 'shared' });
        expect(created[0].data.preset).toMatchObject({ id: 'slack' });
    });

    test('Connect reaches the stub authorize URL', {
        tag: ['@ai-toolsets-shared-apps', '@P1'],
    }, async ({ page, context }) => {
        await stubAvailable(context);
        const state = { connected: false, exchanges: [], authorizeHits: [] };
        const api = `**/api/${orgId()}/ai/toolsets/${TOOLSET_ID}`;
        await context.route(api, (route) =>
            route.request().method() === 'GET'
                ? route.fulfill({ json: sharedToolsetRecord(state.connected) })
                : route.fallback(),
        );
        await context.route(`${api}/oauth/start`, (route) =>
            route.fulfill({ json: { authorize_url: `${SLACK_AUTHORIZE}?state=stub-state` } }),
        );
        await context.route(`${api}/oauth/exchange`, (route) => {
            state.exchanges.push(route.request().postDataJSON());
            state.connected = true;
            return route.fulfill({ json: { connected_as: 'stub-bot@example.com' } });
        });
        // The stub vendor: records the visit, then sends the browser back to the redirect URI.
        await context.route('https://slack.com/oauth/**', (route) => {
            state.authorizeHits.push(route.request().url());
            return route.fulfill({
                status: 302,
                headers: {
                    location: `${baseUrl()}/web/ai/toolsets/oauth/callback?code=stub-code&state=stub-state`,
                },
            });
        });
        await page.goto(
            `${baseUrl()}/web/settings/ai_toolsets?org_identifier=${orgId()}&action=edit&id=${TOOLSET_ID}`,
        );

        await expect(page.locator('[data-test="ai-toolset-oauth-app-shared"]')).toBeVisible({
            timeout: 30000,
        });
        await expect(page.locator('[data-test="ai-toolset-oauth-redirect-uri"]')).toHaveCount(0);

        const popup = page.waitForEvent('popup');
        await page.locator('[data-test="ai-toolset-oauth-connect"]').click();
        await popup;

        await expect(page.locator('[data-test="ai-toolset-oauth-connected-as"]')).toHaveText(
            'Connected as stub-bot@example.com',
            { timeout: 15000 },
        );
        expect(state.authorizeHits).toEqual([`${SLACK_AUTHORIZE}?state=stub-state`]);
        expect(state.exchanges).toEqual([{ code: 'stub-code', state: 'stub-state' }]);
    });
});
